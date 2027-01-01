const { zoneCurrencyCode } = require('../../utils/zoneCurrency');
const moment = require('moment-timezone');
const { Op } = require('sequelize');
const {
    booking,
    bookingAttempt,
    bookingHistory,
    proofOfDeliveries,
    users,
} = require('../../models');
const { chargeOffSession, getIntent, cancelPaymentIntent } = require('../../controllers/stripe');
const { buildStripeChargePresentation } = require('../../utils/stripePaymentMetadata');
const { slotInstant } = require('../../utils/bookingPunctuality');
const { resolveBookingOperationalTimeZone } = require('../../utils/countryTimeZone');
const { noShowWait } = require('../../utils/noShowWait');
const {
    resolveNoShowPolicyForBooking,
    loadBookingForAttempts,
} = require('../../utils/safeNoShowPolicyQuery');
const { attachNoShowPolicyOnBooking } = require('../../utils/bookingPolicyAttach');
const { sendNotification } = require('../../utils/notification');
const { sendEmailViaAPI } = require('../../helper/zeptomailApi');
const {
    ValidationError,
    NotFoundError,
    ConflictError,
} = require('../../middlewares/universalErrorHandler');
const { assertDriverWithinCustomerRadius, getDriverGeofenceStatus } = require('../../utils/driverGeofence');

/** Model default on no_show_policy_configs.graceMinutesOnSite. NULL/missing → this, not 0. */
const DEFAULT_GRACE_MINUTES_ON_SITE = 15;

function resolveGraceMinutesOnSite(config) {
    const raw = config?.graceMinutesOnSite;
    if (raw === null || raw === undefined || raw === '') {
        return DEFAULT_GRACE_MINUTES_ON_SITE;
    }
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : DEFAULT_GRACE_MINUTES_ON_SITE;
}

function notifyAdminAttemptEvent({ alertType, bookingData, title, body, extra = {} }) {
    try {
        const { sendAdminAlert } = require('../Admin/adminAlertService');
        sendAdminAlert({
            alertType,
            title,
            body,
            data: { attemptType: extra.attemptType, ...extra },
            bookingId: bookingData.id,
        }).catch((err) =>
            console.error(`[noShow] admin alert ${alertType} failed:`, err?.message || err)
        );
    } catch (err) {
        console.error(`[noShow] admin alert ${alertType} setup failed:`, err?.message || err);
    }
}

const PICKUP_ARRIVED_STATUS = 5;
const PICKUP_SUCCESS_STATUS = 7;
const AWAITING_COLLECTION_STATUS = 3;
const OUT_FOR_DELIVERY_STATUS = 13;
const DELIVERY_ARRIVED_STATUS = 14;
const DELIVERY_FAILED_STATUS = 15;
const READY_FOR_DELIVERY_STATUS = 12;
const CANCELLED_STATUS = 19;

function syncLiveTrackingSafe(bookingId, bookingStatusId, reason) {
    try {
        const { syncLiveTrackingForBookingStatus } = require('../../utils/liveTrackingRtdb');
        syncLiveTrackingForBookingStatus(bookingId, bookingStatusId, { reason }).catch(() => {});
    } catch (_) { /* ignore */ }
}

const PICKUP_INSTRUCTION_UNATTENDED = new Set([
    'Collect from Outside',
    'Collect from reception/Porter',
    'Collect from the reception',
]);
const DELIVERY_INSTRUCTION_UNATTENDED = new Set([
    'Leave at the door',
    'Deliver to the Reception/Porter',
]);

/**
 * What the customer reads after a failed visit (pure): whose fault it was, what it costs, and
 * that the new time is free.
 */
function failedVisitWords({ attemptType, customersMiss, driverLate = false, feeText = '', charged = false }) {
    const delivery = attemptType === 'delivery';
    const what = delivery ? 'delivery' : 'collection';
    const next = `Please choose a new ${what} time in the app. It is free.`;
    if (!customersMiss) {
        return {
            title: delivery ? 'Sorry, we could not deliver' : 'Sorry, we could not collect',
            body: `${driverLate ? 'Our driver did not come at the time you booked' : `We could not complete your ${what}`}. There is no charge. ${next}`,
        };
    }
    let money = 'There is no charge this time.';
    if (feeText) money = charged
        ? `A missed ${what} fee of ${feeText} was charged to your card.`
        : `A missed ${what} fee of ${feeText} ${delivery ? 'has been added to what you pay at delivery' : 'will be added to your next payment'}.`;
    const ifCancelled = delivery || feeText ? '' : ' If you cancel the order instead, a cancellation fee applies.';
    return {
        title: delivery ? 'We missed you at delivery' : 'We missed you at collection',
        body: `Our driver came but could not meet you. ${money} ${next}${ifCancelled}`,
    };
}

class NoShowEnforcementService {
    _roundMoney(value) {
        return Math.round((parseFloat(value) || 0) * 100) / 100;
    }

    _normalizeAttemptType(type) {
        const normalized = String(type || '').trim().toLowerCase();
        if (normalized === 'pickup' || normalized === 'delivery') return normalized;
        throw new ValidationError('type must be pickup or delivery');
    }

    _expectedArrivedStatus(attemptType) {
        return attemptType === 'pickup' ? PICKUP_ARRIVED_STATUS : DELIVERY_ARRIVED_STATUS;
    }

    /**
     * Delivery leg of an order whose cash is not collected yet (cash order, or a card order
     * whose balance is paid in cash): it may not be left unattended — the driver takes it back
     * to the shop ("Delivery failed — customer unavailable") and the no-show fee is added to
     * what is collected on the next delivery. Same collect rule the delivery screens use
     * (buildCollectPaymentFlags). Never throws: when the bill cannot be read, nothing is blocked.
     * @returns {Promise<{ blocked: boolean, amountDueNow: number, currency: string|null, message: string|null }>}
     */
    async _unpaidCashAtDelivery(bookingId) {
        const none = { blocked: false, amountDueNow: 0, currency: null, message: null };
        try {
            const row = await booking.findByPk(bookingId, {
                attributes: ['id', 'paymentType', 'paymentConfirmed', 'balancePaymentMethod', 'balanceCollectedVia'],
                raw: true,
            });
            if (!row) return none;
            const invoiceManagementService = require('./invoiceManagementService');
            const { buildCollectPaymentFlags } = require('../../utils/invoicePaymentSummary');
            const ps = await invoiceManagementService.getPaymentSummaryForBooking(bookingId);
            const flags = buildCollectPaymentFlags({
                paymentType: row.paymentType,
                paymentConfirmed: Boolean(row.paymentConfirmed),
                amountDueNow: ps?.amountDueNow,
                balancePaymentMethod: row.balancePaymentMethod,
                balanceCollectedVia: row.balanceCollectedVia,
                billingPaymentStatus: ps?.billingPaymentStatus || 'Pending',
                bookingStatusId: DELIVERY_ARRIVED_STATUS,
            });
            if (!flags.collectPaymentAfterDelivery) return none;
            const amount = this._roundMoney(flags.amountDueNow);
            const sym = ps?.currencySymbol || '';
            return {
                blocked: true,
                amountDueNow: amount,
                currency: ps?.currency || null,
                message:
                    `${sym}${amount.toFixed(2)} cash is still to be collected for this order, so it cannot be left unattended. ` +
                    'Take it back to the shop: use "Delivery failed — customer unavailable". ' +
                    'The customer is told, and the fee is added to what they pay on the next delivery.',
            };
        } catch (err) {
            console.warn(`[noShow] cash check for booking ${bookingId} failed:`, err?.message || err);
            return none;
        }
    }

    async _loadBooking(bookingId) {
        const row = await loadBookingForAttempts(bookingId, ['orderTrackId', 'policySnapshot']);
        if (!row) throw new NotFoundError(`Booking ${bookingId} not found`);
        return row;
    }

    async _sendCustomerAttemptFailureEmail({
        bookingData,
        attemptType,
        feeAmount = 0,
        feeCurrency, // ISO code of the fee (calculateNoShowFee always sets it)
        maxAttemptsReached = false,
        extraText = '',
        words = null, // failedVisitWords: whose fault it was, the fee and what to do
    }) {
        try {
            const customer = await users.findOne({
                where: { id: bookingData.customerId },
                attributes: ['email', 'firstName'],
            });
            if (!customer?.email) return;

            const customerName = customer.firstName || 'Customer';
            const orderRef = bookingData.orderTrackId || bookingData.id;
            const numericFee = Number.parseFloat(feeAmount) || 0;
            const feeText = numericFee > 0 ? `\nNo-show fee: ${feeCurrency} ${numericFee.toFixed(2)}` : '';

            let subject = 'Action required on your laundry order';
            let text = '';
            if (attemptType === 'pickup') {
                if (maxAttemptsReached) {
                    subject = 'Pickup attempts exhausted - order cancelled';
                    const moneyText = extraText ? `\n${extraText}` : '';
                    text = `Hi ${customerName},\n\nYour pickup attempts were exhausted and order #${orderRef} has been cancelled.${feeText}${moneyText}\n\nIf needed, please place a new order in the app.\n\n- Just Dry Cleaners`;
                } else {
                    subject = 'Pickup attempt failed - please reschedule';
                    text = `Hi ${customerName},\n\nWe were unable to complete pickup for order #${orderRef}. Please reschedule your collection slot in the app.${feeText}\n\n- Just Dry Cleaners`;
                }
            } else {
                subject = 'Delivery attempt failed - please reschedule';
                text = `Hi ${customerName},\n\nWe were unable to complete delivery for order #${orderRef}. Please reschedule your delivery slot in the app.${feeText}\n\n- Just Dry Cleaners`;
            }
            if (words) {
                subject = `${words.title} - order #${orderRef}`;
                text = `Hi ${customerName},\n\n${words.body}\n\n- Just Dry Cleaners`;
            }

            const html = `<div style="font-family:Arial,sans-serif;line-height:1.6"><p>${text.replace(/\n/g, '<br/>')}</p></div>`;
            await sendEmailViaAPI({
                to: customer.email,
                subject,
                text,
                html,
            });
        } catch (err) {
            console.error('[noShow] Failed to send attempt failure email:', err?.message || err);
        }
    }

    /**
     * Charge no-show fee on saved card (off-session). Non-blocking — caller still completes fail flow.
     */
    async _attemptNoShowFeeCharge({ bookingData, feeResult, attemptId, attemptType }) {
        const chargeAmount = parseFloat(feeResult?.feeAmount) || 0;
        if (chargeAmount <= 0 || feeResult?.feeWaived) {
            return { stripeChargeResult: null, stripeChargeError: null, stripeCharged: false };
        }

        const stripeBooking = await loadBookingForAttempts(bookingData.id, [
            'paymentMethodId',
            'paymentType',
            'orderTrackId',
            'adminAssignedShopId',
        ]);
        const paymentMethodId = stripeBooking?.paymentMethodId;
        if (!paymentMethodId) {
            return {
                stripeChargeResult: null,
                stripeChargeError: 'No saved payment method found for this booking',
                stripeCharged: false,
            };
        }

        const customerData = await users.findOne({
            where: { id: bookingData.customerId },
            attributes: ['id', 'firstName', 'lastName', 'email', 'stripeCustomerId'],
        });

        if (!customerData?.stripeCustomerId) {
            return {
                stripeChargeResult: null,
                stripeChargeError: 'No Stripe customer ID found for this customer',
                stripeCharged: false,
            };
        }

        // calculateNoShowFee always sets it: the policy's currency, else the zone's.
        const currency = feeResult.currency;

        try {
            const idempotencyKey = `noshow-${attemptType}-booking-${bookingData.id}-attempt-${attemptId}`;
            const stripePresentation = buildStripeChargePresentation({
                chargeType: 'no_show_fee',
                bookingId: bookingData.id,
                orderTrackId: stripeBooking.orderTrackId,
                amount: chargeAmount,
                currency,
                paymentType: stripeBooking.paymentType || 'card',
                customer: customerData,
                agent: {},
                zoneId: bookingData.zoneId,
                laundryShopId: stripeBooking.adminAssignedShopId,
                extra: {
                    attemptType,
                    attemptId,
                    policyApplied: feeResult.policyApplied || 'no_show_fee',
                },
            });

            const stripeChargeResult = await chargeOffSession(
                chargeAmount,
                customerData.stripeCustomerId,
                paymentMethodId,
                idempotencyKey,
                stripePresentation
            );

            console.log(
                `✅ No-show charge of ${chargeAmount} ${currency} for booking ${bookingData.id} (${attemptType} attempt ${attemptId})`
            );

            return {
                stripeChargeResult: {
                    id: stripeChargeResult.id,
                    status: stripeChargeResult.status,
                    amount: stripeChargeResult.amount,
                },
                stripeChargeError: null,
                stripeCharged: true,
            };
        } catch (chargeErr) {
            const message = chargeErr.message || String(chargeErr);
            console.error(
                `❌ Failed to charge no-show fee for booking ${bookingData.id}:`,
                message
            );
            return {
                stripeChargeResult: null,
                stripeChargeError: message,
                stripeCharged: false,
            };
        }
    }

    /**
     * Take an attempt's no-show fee: charge the saved card, else record it as owed (added to
     * the customer's next bill). A missed delivery's owed fee goes straight on this order's
     * bill, so it is collected with the cash on the next delivery attempt.
     */
    async _collectAttemptFee({ bookingData, feeResult, attemptId, attemptType, actorUserId }) {
        const stripeCharge = await this._attemptNoShowFeeCharge({
            bookingData,
            feeResult,
            attemptId,
            attemptType,
        });
        const ofs = require('../outstandingFeeService');
        const detail = attemptType === 'pickup' ? 'missed collection' : 'missed delivery';

        // Not charged now (cash order, no card, declined card): the customer owes it to this
        // order's shop and it is added to their next bill (services/outstandingFeeService.js).
        if (Number(feeResult.feeAmount) > 0 && !feeResult.feeWaived && !stripeCharge.stripeCharged) {
            await ofs.recordUnpaidFee({
                feeType: 'no_show',
                sourceRefId: attemptId,
                bookingId: bookingData.id,
                amount: feeResult.feeAmount,
                currency: feeResult.currency,
                detail,
                actorType: 'agent',
                actorId: actorUserId || null,
            });
            if (attemptType === 'delivery') {
                // The order comes back to the shop unpaid: its next delivery collects the fee
                // with the rest of the bill ("Customer not available fee" line, amountDueNow).
                try {
                    await ofs.applyFeesToBooking(
                        { id: bookingData.id, customerId: bookingData.customerId, orderTrackId: bookingData.orderTrackId, bookingStatusId: DELIVERY_FAILED_STATUS },
                        { currency: feeResult.currency, actorType: 'agent' }
                    );
                } catch (applyErr) {
                    console.warn(`[noShow] fee not put on bill of booking ${bookingData.id}:`, applyErr?.message || applyErr);
                }
            }
        }
        // Charged to the card now: the platform holds it; the order's shop gets its share.
        if (Number(feeResult.feeAmount) > 0 && !feeResult.feeWaived && stripeCharge.stripeCharged) {
            await ofs.recordChargedFee({
                feeType: 'no_show',
                sourceRefId: attemptId,
                bookingId: bookingData.id,
                amount: feeResult.feeAmount,
                currency: feeResult.currency,
                detail,
                paymentIntentId: stripeCharge.stripeChargeResult?.id || null,
                actorType: 'agent',
                actorId: actorUserId || null,
            });
        }
        return stripeCharge;
    }

    /**
     * A booking cancelled after its last missed pickup (status 19): the customer gets back
     * everything prepaid except the fee of that attempt.
     *  - card captured at "On the way": the fee is kept from the captured payment (any part
     *    above it is charged / owed like any no-show fee) and the rest is refunded (same refund
     *    helper as a customer cancellation, Stripe + wallet ledger);
     *  - card hold not captured: the hold is released, the fee is charged / owed as usual;
     *  - cash: nothing to refund, the fee is charged to a saved card or owed (next bill).
     * Promotions and credit held by the booking are released (as a customer cancellation).
     * Idempotent: the fee rows are keyed by the attempt, a refund is never made twice (wallet
     * ledger + Stripe idempotency key), a released hold stays released.
     *
     * The fee is never taken twice: when it was already kept from the payment (ledger row
     * -attemptId) that amount is kept again on a rerun; when it was already charged or recorded
     * as owed on its own (ledger row +attemptId: orders cancelled before this refund existed)
     * or the caller found it charged separately (feeTakenSeparately), nothing is kept and the
     * whole payment is refunded.
     * @param {boolean} [opts.chargeMissingFee=true] false: never charge the card / record an
     *   owed fee now (the admin catch-up for old orders only gives money back).
     * @param {boolean} [opts.feeTakenSeparately=false] the fee was charged on its own already.
     */
    async settlePickupAttemptsExhausted({
        bookingId,
        attemptId = null,
        actorUserId = null,
        chargeMissingFee = true,
        feeTakenSeparately = false,
    }) {
        const { billingDetails, tip, wallet, customerOutstandingFee } = require('../../models');
        const b = await booking.findByPk(bookingId, {
            attributes: [
                'id', 'customerId', 'bookingStatusId', 'zoneId', 'orderTrackId', 'orderAmount',
                'paymentType', 'paymentConfirmed', 'paymentIntentId', 'paymentMethodId',
                'laundryShopId', 'adminAssignedShopId',
            ],
            include: [
                { model: billingDetails, as: 'billingDetail', required: false, attributes: ['upfrontAmount', 'serviceCharge', 'total', 'paymentStatus', 'creditAtBooking'] },
                { model: tip, as: 'tips', required: false, attributes: ['id', 'amount'] },
            ],
        });
        if (!b) throw new NotFoundError(`Booking ${bookingId} not found`);
        if (Number(b.bookingStatusId) !== CANCELLED_STATUS) {
            throw new ValidationError('Only a cancelled booking is refunded after missed pickups');
        }

        const attempt = await bookingAttempt.findOne({
            where: {
                bookingId,
                attemptType: 'pickup',
                status: 'failed',
                ...(attemptId ? { id: attemptId } : {}),
            },
            order: [['id', 'DESC']],
        });
        const fee = attempt && !attempt.feeWaived ? this._roundMoney(attempt.feeAmount) : 0;
        const bookingCurrency = await zoneCurrencyCode(b.zoneId);
        const feeCurrency = attempt?.feeCurrency || bookingCurrency;
        const isCard = (b.paymentType || 'card') !== 'cash';
        const ofs = require('../outstandingFeeService');
        const cancelBookingService = require('../Customer/cancelBookingService');

        const out = {
            bookingId: Number(bookingId),
            paymentType: b.paymentType || 'card',
            currency: bookingCurrency,
            feeAmount: fee,
            feeCurrency,
            prepaid: 0,
            feeRetainedFromPrepaid: 0,
            feeCharge: null,
            feeTakenSeparately: false,
            holdReleased: false,
            refundAmount: 0,
            // Customer credit that paid at booking and went back (less a fee the card did not cover).
            creditReturned: 0,
            alreadyRefunded: false,
            refund: null,
            errors: [],
        };

        // Fee of this attempt already taken / owed (a rerun): never charge it again.
        //  -attempt.id: kept from the captured payment; +attempt.id: charged or owed on its own.
        const feeRows = attempt
            ? await customerOutstandingFee
                  .findAll({
                      where: { feeType: 'no_show', sourceRefId: [attempt.id, -attempt.id] },
                      attributes: ['sourceRefId', 'amount'],
                      raw: true,
                  })
                  .catch(() => [])
            : [];
        const keptRow = feeRows.find((r) => Number(r.sourceRefId) === -Number(attempt?.id));
        const separateRow = feeRows.find((r) => Number(r.sourceRefId) === Number(attempt?.id));
        const feeAlreadyRecorded = feeRows.length > 0;
        out.feeTakenSeparately = Boolean(feeTakenSeparately || (separateRow && !keptRow));
        const chargeFee = async (amount) => {
            if (!attempt || amount <= 0 || feeAlreadyRecorded || feeTakenSeparately || !chargeMissingFee) return null;
            return this._collectAttemptFee({
                bookingData: b,
                feeResult: { feeAmount: amount, currency: feeCurrency, feeWaived: false, policyApplied: 'no_show_fee' },
                attemptId: attempt.id,
                attemptType: 'pickup',
                actorUserId,
            });
        };

        let split = cancelBookingService.splitCancelMoney({ booking: b, fee: 0 });
        if (isCard && b.paymentConfirmed) {
            const prepaid = this._roundMoney(cancelBookingService.resolvePrepaidChargedAmount(b));
            out.prepaid = prepaid;
            // Kept from the captured payment only when it is in the same currency, and only
            // when the fee was not taken on its own already.
            let retained;
            if (keptRow) retained = this._roundMoney(keptRow.amount);
            else if (out.feeTakenSeparately) retained = 0;
            else retained = feeCurrency === bookingCurrency ? Math.min(prepaid, fee) : 0;
            out.feeRetainedFromPrepaid = this._roundMoney(retained);
            // The kept part is recorded first, so a rerun after a crash never mistakes the
            // charged remainder (+attempt.id) for a fee taken entirely on its own.
            if (retained > 0 && attempt) {
                await ofs.recordChargedFee({
                    feeType: 'no_show',
                    sourceRefId: -attempt.id,
                    bookingId,
                    amount: retained,
                    currency: feeCurrency,
                    detail: 'missed collection, kept from the upfront card payment',
                    paymentIntentId: b.paymentIntentId || null,
                    actorType: 'agent',
                    actorId: actorUserId || null,
                });
            }

            out.feeCharge = await chargeFee(this._roundMoney(fee - retained));

            // The fee comes off the card part first; credit goes back to credit, not to the card.
            split = cancelBookingService.splitCancelMoney({ booking: b, fee, retained });
            const refundDue = split.refundToCard;
            const prior = await wallet.findOne({
                where: { bookingId, userId: b.customerId, referenceType: 'customer_refund' },
                attributes: ['id', 'amount'],
            });
            if (prior) {
                out.alreadyRefunded = true;
                out.refundAmount = this._roundMoney(prior.amount);
            } else if (refundDue > 0) {
                try {
                    if (b.paymentIntentId) {
                        const customer = await users.findOne({
                            where: { id: b.customerId },
                            attributes: ['id', 'firstName', 'lastName', 'email', 'stripeCustomerId'],
                        });
                        const { buildStripeRefundPresentation } = require('../../utils/stripePaymentMetadata');
                        const presentation = buildStripeRefundPresentation({
                            bookingId,
                            orderTrackId: b.orderTrackId,
                            amountRefunded: refundDue,
                            feeRetained: split.feeFromCard,
                            currency: bookingCurrency,
                            customer: customer || { id: b.customerId },
                        });
                        out.refund = await cancelBookingService.processRefund(
                            b.customerId,
                            bookingId,
                            refundDue,
                            bookingCurrency,
                            b.paymentIntentId,
                            b.orderTrackId,
                            presentation
                        );
                    } else {
                        out.refund = await cancelBookingService.processWalletRefundOnly(
                            b.customerId,
                            bookingId,
                            refundDue,
                            bookingCurrency
                        );
                    }
                    out.refundAmount = this._roundMoney(out.refund?.refundAmount || 0);
                    out.alreadyRefunded = Boolean(out.refund?.alreadyRefunded);
                } catch (refundErr) {
                    out.errors.push(`refund failed: ${refundErr?.message || refundErr}`);
                }
            }
        } else if (isCard && b.paymentIntentId) {
            // Hold placed at booking, never captured: release it, then take the fee as usual.
            try {
                const intent = await getIntent(b.paymentIntentId);
                if (intent?.status === 'requires_capture') {
                    await cancelPaymentIntent(b.paymentIntentId, {
                        cancellation_reason: 'abandoned',
                        idempotencyKey: `noshow-exhausted-release-hold-${bookingId}`,
                    });
                    out.holdReleased = true;
                } else if (intent?.status === 'canceled') {
                    out.holdReleased = true;
                }
            } catch (holdErr) {
                out.errors.push(`hold release failed: ${holdErr?.message || holdErr}`);
            }
            out.feeCharge = await chargeFee(fee);
        } else {
            // Cash (or a card order with nothing taken): nothing to refund; the fee is charged
            // to a saved card or owed on the customer's next bill.
            out.feeCharge = await chargeFee(fee);
        }

        // Give back the promotions and credit this booking held (never throws).
        const creditBack = await cancelBookingService.returnBookingCredit(
            bookingId,
            split,
            'Cancelled after missed pickup attempts'
        );
        out.creditReturned = creditBack.returned;
        return out;
    }

    /** The fee in the customer's words ("£10.00"), empty when there is none. */
    async _feeText(feeResult) {
        const fee = this._roundMoney(feeResult?.feeWaived ? 0 : feeResult?.feeAmount);
        if (!(fee > 0)) return '';
        let sym = '';
        try {
            const { warmCurrencySymbols, currencySymbolOf } = require('../../utils/currencySymbols');
            await warmCurrencySymbols();
            sym = currencySymbolOf(feeResult.currency) || '';
        } catch (_) { /* plain number */ }
        return `${sym}${fee.toFixed(2)}`;
    }

    /** Visits that failed because of us never cancel the order: the office has to step in. */
    async _alertRepeatedOwnFailures(bookingData, maxAttempts) {
        try {
            const { isCustomersMiss } = require('../../utils/missedPickupFee');
            const failed = await bookingAttempt.findAll({
                where: { bookingId: bookingData.id, attemptType: 'pickup', status: 'failed' },
                attributes: ['attemptType', 'status', 'feeWaived', 'feeWaiveReason', 'failureChargesFee'],
                raw: true,
            });
            const ours = failed.filter((a) => !isCustomersMiss(a)).length;
            if (ours < maxAttempts) return;
            notifyAdminAttemptEvent({
                alertType: 'pickup_failed_by_us',
                bookingData,
                title: `We missed ${ours} collections`,
                body: `Order #${bookingData.orderTrackId || bookingData.id}: ${ours} collections failed because of the driver or the shop. The order is still open and the customer was not charged. Please call the customer and assign another driver or shop.`,
                extra: { attemptType: 'pickup' },
            });
        } catch (err) {
            console.error(`[noShow] repeated failures check for booking ${bookingData.id}:`, err?.message || err);
        }
    }

    /** Customer words for the money after a cancellation for missed pickups. */
    async _exhaustedMoneyText(settlement, feeResult) {
        if (!settlement) return '';
        let sym = '';
        try {
            const { warmCurrencySymbols, currencySymbolOf } = require('../../utils/currencySymbols');
            await warmCurrencySymbols();
            sym = currencySymbolOf(settlement.currency || feeResult.currency) || '';
        } catch (_) { /* plain numbers */ }
        const money = (n) => `${sym}${this._roundMoney(n).toFixed(2)}`;
        const fee = Number(feeResult?.feeWaived ? 0 : feeResult?.feeAmount) || 0;
        const parts = [];
        if (fee > 0) parts.push(`A missed-collection fee of ${money(fee)} applies.`);
        if (settlement.refundAmount > 0) {
            parts.push(`${money(settlement.refundAmount)} has been refunded to your card${settlement.feeRetainedFromPrepaid > 0 && !(settlement.creditReturned > 0) ? ` (${money(settlement.prepaid)} paid minus the ${money(settlement.feeRetainedFromPrepaid)} fee)` : ''}.`);
        } else if (settlement.holdReleased) {
            parts.push('The hold on your card has been released.');
        }
        if (settlement.creditReturned > 0) {
            parts.push(`${money(settlement.creditReturned)} is back in your credit.`);
        }
        return parts.join(' ');
    }

    async resolveNoShowPolicy(bookingData) {
        return resolveNoShowPolicyForBooking({
            noShowPolicyId: bookingData.noShowPolicyId,
            zoneId: bookingData.zoneId,
            policySnapshot: bookingData.policySnapshot,
        });
    }

    _resolveOrderValue(bookingData) {
        const orderAmount = parseFloat(bookingData.orderAmount) || 0;
        const subTotal = parseFloat(bookingData.subTotal) || 0;
        return orderAmount > 0 ? orderAmount : subTotal;
    }

    /** [zoneCurrency]: the booking zone's currency, used when the policy names none. */
    _calculateBaseFee(config, attemptType, orderValue, zoneCurrency) {
        if (!config) return { fee: 0, currency: zoneCurrency };

        if (attemptType === 'pickup' && !config.enableForPickup) {
            return { fee: 0, currency: config.currency || zoneCurrency, disabled: true };
        }
        if (attemptType === 'delivery' && !config.enableForDelivery) {
            return { fee: 0, currency: config.currency || zoneCurrency, disabled: true };
        }

        const currency = config.currency || zoneCurrency;
        const feeType = config.feeType || 'absolute';
        let fee = 0;

        const pickupFee = parseFloat(config.pickupNoShowFee) || 0;
        const deliveryFee = parseFloat(
            config.useUnifiedFee ? config.pickupNoShowFee : config.deliveryNoShowFee
        ) || 0;
        const absoluteFee = attemptType === 'pickup' ? pickupFee : deliveryFee;

        if (feeType === 'absolute' || feeType === 'both') {
            fee += absoluteFee;
        }
        if (feeType === 'percentage' || feeType === 'both') {
            const pct = parseFloat(config.percentageFee) || 0;
            fee += (orderValue * pct) / 100;
        }

        return { fee: this._roundMoney(fee), currency };
    }

    async _countCustomerChargedNoShows(customerId, windowDays) {
        const since = moment().subtract(windowDays, 'days').toDate();
        return bookingAttempt.count({
            where: {
                status: 'failed',
                feeWaived: false,
                feeAmount: { [Op.gt]: 0 },
                createdAt: { [Op.gte]: since },
            },
            include: [
                {
                    model: booking,
                    as: 'booking',
                    required: true,
                    where: { customerId },
                    attributes: [],
                },
            ],
        });
    }

    /**
     * No-shows by this customer in the last windowDays days; attemptType null = pickup and delivery.
     * Only the customer's own no-shows count toward auto-forgive and the cap: a failed attempt
     * whose fee was waived because the driver was late or too early, or whose reason carries no fee (not the
     * customer's fault), is left out.
     */
    async _countCustomerFailedAttempts(customerId, attemptType, windowDays) {
        const since = moment().subtract(windowDays, 'days').toDate();
        return bookingAttempt.count({
            where: {
                ...(attemptType ? { attemptType } : {}),
                status: 'failed',
                createdAt: { [Op.gte]: since },
                [Op.and]: [
                    { [Op.or]: [{ failureChargesFee: null }, { failureChargesFee: { [Op.ne]: false } }] },
                    { [Op.or]: [{ feeWaiveReason: null }, { [Op.and]: [{ feeWaiveReason: { [Op.notLike]: 'Driver arrived%' } }, { feeWaiveReason: { [Op.notLike]: 'Marked before%' } }] }] },
                ],
            },
            include: [
                {
                    model: booking,
                    as: 'booking',
                    required: true,
                    where: { customerId },
                    attributes: [],
                },
            ],
        });
    }

    async calculateNoShowFee({
        bookingData,
        attemptType,
        driverLateMinutes = 0,
        beforeWindow = false,
        policyRecord,
    }) {
        const config = policyRecord?.noShowConfig;
        const orderValue = this._resolveOrderValue(bookingData);
        const base = this._calculateBaseFee(
            config,
            attemptType,
            orderValue,
            await zoneCurrencyCode(bookingData.zoneId)
        );

        if (base.disabled) {
            return {
                feeAmount: 0,
                currency: base.currency,
                feeWaived: true,
                feeWaiveReason: 'Policy disabled for this attempt type',
                policyApplied: 'disabled',
            };
        }

        let feeAmount = base.fee;
        let feeWaived = false;
        let feeWaiveReason = null;
        let policyApplied = 'no_show_fee';

        // No penalty when the driver arrived AFTER the scheduled window — it's
        // not the customer's fault. Admin-configurable per no-show policy:
        //   waiveFeeIfDriverLate — master on/off (default ON)
        //   driverLateSLA        — minutes of driver lateness tolerated before
        //                          the waiver applies (0 = any lateness waives)
        // When no config exists the waiver defaults ON with 0 grace.
        const driverLateWaiverEnabled = config ? config.waiveFeeIfDriverLate !== false : true;
        const parsedGrace = parseInt(config?.driverLateSLA, 10);
        const driverLateGrace = Number.isFinite(parsedGrace) && parsedGrace > 0 ? parsedGrace : 0;
        if (driverLateWaiverEnabled && driverLateMinutes > driverLateGrace) {
            feeAmount = 0;
            feeWaived = true;
            feeWaiveReason = `Driver arrived ${driverLateMinutes}m after the scheduled window`;
            policyApplied = 'driver_late_waiver';
        }
        // Marked before the customer had to be there (admin's bypass): never a fee.
        if (beforeWindow) {
            feeAmount = 0;
            feeWaived = true;
            feeWaiveReason = 'Marked before the booked window started';
            policyApplied = 'before_window';
        }

        // Per-customer cap: after N no-shows in the cap window the customer has used up their
        // leeway. With "Require payment after cap" (default on) the fee is then always charged —
        // no more auto-forgive. Turned off, reaching the cap waives the fee (the older behaviour).
        let capReached = false;
        if (!feeWaived && config?.perCustomerCap) {
            const capWindow = config.capWindowDays || 90;
            const priorNoShows = await this._countCustomerFailedAttempts(
                bookingData.customerId,
                null,
                capWindow
            );
            capReached = priorNoShows >= config.perCustomerCap;
            if (capReached && config.requirePaymentAfterCap === false) {
                feeAmount = 0;
                feeWaived = true;
                feeWaiveReason = `Per-customer cap reached (${config.perCustomerCap} in ${capWindow}d)`;
                policyApplied = 'customer_cap';
            } else if (capReached) {
                policyApplied = 'payment_after_cap';
            }
        }

        if (!feeWaived && !capReached && config?.autoForgiveFirstNoShow) {
            const forgivePeriod = config.autoForgivePeriod || 30;
            const forgiveCount = config.autoForgiveCount || 1;
            const priorFails = await this._countCustomerFailedAttempts(
                bookingData.customerId,
                attemptType,
                forgivePeriod
            );
            if (priorFails < forgiveCount) {
                feeAmount = 0;
                feeWaived = true;
                feeWaiveReason = `Auto-forgive (${priorFails + 1}/${forgiveCount})`;
                policyApplied = 'auto_forgive';
            }
        }

        return {
            feeAmount: this._roundMoney(feeAmount),
            currency: base.currency,
            feeWaived,
            feeWaiveReason,
            policyApplied,
            orderValue,
        };
    }

    /**
     * Minutes the driver was late vs the scheduled window END for this leg
     * (pickup uses collectionDate/collectionTimeTo, delivery uses
     * deliveryDate/deliveryTimeTo). 0 when on time / early or when the window
     * cannot be resolved. Drives the "no penalty for a late driver" waiver.
     */
    async _computeDriverLateMinutes(bookingData, attemptType, arrivedAt) {
        if (!arrivedAt) return 0;
        const isPickup = attemptType === 'pickup';
        const dateVal = isPickup ? bookingData.collectionDate : bookingData.deliveryDate;
        const timeTo = isPickup ? bookingData.collectionTimeTo : bookingData.deliveryTimeTo;
        const windowEnd = slotInstant(dateVal, timeTo, true, await resolveBookingOperationalTimeZone(bookingData));
        if (!windowEnd) return 0;
        const arrived = arrivedAt instanceof Date ? arrivedAt : new Date(arrivedAt);
        if (Number.isNaN(arrived.getTime())) return 0;
        const lateMs = arrived.getTime() - windowEnd.getTime();
        return lateMs > 0 ? Math.floor(lateMs / 60000) : 0;
    }

    /**
     * From when the driver may mark a no-show (utils/noShowWait.js), as the app shows it.
     * `waitMessage`: why they cannot yet, when it is not the ordinary wait at the door.
     */
    async _graceState(bookingData, attemptType, arrivedAt, graceMinutes) {
        const isPickup = attemptType === 'pickup';
        const day = isPickup ? bookingData.collectionDate : bookingData.deliveryDate;
        const from = isPickup ? bookingData.collectionTimeFrom : bookingData.deliveryTimeFrom;
        // The booked window is wall clock where the order is, whatever clock the server runs on.
        const tz = await resolveBookingOperationalTimeZone(bookingData);
        const windowStart = slotInstant(day, from, false, tz);
        const runtimeSettings = require('../Admin/runtimeSettingsService');
        const bypassOn = await runtimeSettings.getBoolean('noShowBypassEnabled');
        const now = Date.now();
        const wait = noShowWait({
            arrivedAt,
            graceMinutes,
            windowStart,
            windowEnd: slotInstant(day, isPickup ? bookingData.collectionTimeTo : bookingData.deliveryTimeTo, true, tz),
            bypassMinutes: bypassOn ? await runtimeSettings.getInteger('noShowBypassMinutes') : null,
            now,
        });
        const graceElapsed = now >= wait.allowedAt;
        let waitMessage = null;
        if (!graceElapsed && wait.reason === 'window') {
            const start = moment.tz(windowStart, tz);
            const today = start.isSame(moment.tz(now, tz), 'day');
            const when = `${today ? '' : `${start.format('ddd D MMM')} at `}${start.format('HH:mm')}`;
            waitMessage = `The ${isPickup ? 'collection' : 'delivery'} window starts ${today ? 'at' : 'on'} ${when}. You can mark the customer as not available only once it has started.`;
        }
        return {
            graceMinutes: wait.waitMinutes,
            graceEndAt: new Date(wait.allowedAt).toISOString(),
            graceElapsed,
            graceSecondsRemaining: graceElapsed ? 0 : Math.ceil((wait.allowedAt - now) / 1000),
            canMarkFailed: graceElapsed,
            waitMessage,
            beforeWindow: wait.beforeWindow,
        };
    }

    _unattendedOptions(config, bookingData, attemptType) {
        if (!config) return [];

        const options = [];
        if (attemptType === 'pickup') {
            if (config.pickupBagAtDoor && bookingData.driverInstructionOptions === 'Collect from Outside') {
                options.push({ method: 'bag_at_door', label: 'Bag at door' });
            }
            if (
                config.concierge &&
                PICKUP_INSTRUCTION_UNATTENDED.has(bookingData.driverInstructionOptions) &&
                bookingData.driverInstructionOptions !== 'Collect from Outside'
            ) {
                options.push({ method: 'concierge', label: 'Concierge / reception' });
            }
            if (config.locker) {
                options.push({ method: 'locker', label: 'Locker' });
            }
        } else {
            if (
                config.deliveryLeaveAtDoor &&
                bookingData.driverInstructionOptions1 === 'Leave at the door'
            ) {
                options.push({ method: 'bag_at_door', label: 'Leave at door' });
            }
            if (
                config.concierge &&
                bookingData.driverInstructionOptions1 === 'Deliver to the Reception/Porter'
            ) {
                options.push({ method: 'concierge', label: 'Concierge / reception' });
            }
            if (config.locker) {
                options.push({ method: 'locker', label: 'Locker' });
            }
        }

        return options;
    }

    async getOpenAttempt(bookingId, attemptType) {
        return bookingAttempt.findOne({
            where: {
                bookingId,
                attemptType,
                status: 'arrived',
            },
            order: [['id', 'DESC']],
        });
    }

    async completeOpenAttempt(bookingId, attemptType) {
        const normalizedType = this._normalizeAttemptType(attemptType);
        const openAttempt = await this.getOpenAttempt(bookingId, normalizedType);
        if (!openAttempt) return null;

        await openAttempt.update({
            status: 'completed',
            completedAt: new Date(),
            feeAmount: 0,
            feeWaived: true,
            feeWaiveReason: 'Successful completion',
        });
        return openAttempt;
    }

    async openAttempt({ bookingId, attemptType, driverId }) {
        const normalizedType = this._normalizeAttemptType(attemptType);
        const bookingData = await this._loadBooking(bookingId);

        const existing = await this.getOpenAttempt(bookingId, normalizedType);
        if (existing) return existing;

        // Every visit has its own number, also one that failed because of us (those are not in
        // pickupAttemptCount, which counts toward the automatic cancellation).
        const attemptNumber = 1 + await bookingAttempt.count({
            where: { bookingId, attemptType: normalizedType, status: { [Op.ne]: 'superseded' } },
        });

        const policyRecord = await this.resolveNoShowPolicy(bookingData);
        if (policyRecord?.id && !bookingData.noShowPolicyId) {
            await attachNoShowPolicyOnBooking(bookingId, bookingData.zoneId);
        }

        return bookingAttempt.create({
            bookingId,
            attemptType: normalizedType,
            attemptNumber,
            status: 'arrived',
            arrivedAt: new Date(),
            driverId: driverId || bookingData.driverId || null,
            noShowPolicyId: policyRecord?.id || null,
            feeAmount: 0,
            feeCurrency:
                policyRecord?.noShowConfig?.currency || (await zoneCurrencyCode(bookingData.zoneId)),
        });
    }

    async getAttemptOptions(bookingId, attemptType, driverCoords = {}) {
        const normalizedType = this._normalizeAttemptType(attemptType);
        const bookingData = await this._loadBooking(bookingId);
        const expectedStatus = this._expectedArrivedStatus(normalizedType);

        if (bookingData.bookingStatusId !== expectedStatus) {
            throw new ValidationError(
                `Booking must be in arrived status (${expectedStatus}) for ${normalizedType} attempt options`
            );
        }

        const openAttempt = await this.getOpenAttempt(bookingId, normalizedType);
        if (!openAttempt) {
            throw new ConflictError('No open attempt found. Mark Arrived first.');
        }

        // The Arrived screen polls this every 30 s: the policy, fail instructions and fail
        // reasons are admin settings, kept in memory for a minute. Time / attempt / geofence /
        // contact state below is read fresh on every call.
        const { memoFor } = require('../../utils/shortLivedCache');
        const STATIC_LOOKUP_MS = 60 * 1000;
        const policyRecord = bookingData.policySnapshot
            ? await this.resolveNoShowPolicy(bookingData)
            : await memoFor(
                  `noShowPolicy:${bookingData.noShowPolicyId ?? ''}:${bookingData.zoneId ?? ''}`,
                  STATIC_LOOKUP_MS,
                  () => this.resolveNoShowPolicy(bookingData)
              );
        const config = policyRecord?.noShowConfig;
        const graceMinutes = resolveGraceMinutesOnSite(config);
        const { beforeWindow, ...grace } = await this._graceState(bookingData, normalizedType, openAttempt.arrivedAt, graceMinutes);
        const feePreview = await this.calculateNoShowFee({
            bookingData,
            attemptType: normalizedType,
            driverLateMinutes: 0,
            beforeWindow,
            policyRecord,
        });

        let geofence;
        try {
            geofence = await getDriverGeofenceStatus({
                bookingId,
                leg: normalizedType,
                driverLat: driverCoords.driverLat,
                driverLng: driverCoords.driverLng,
                geofenceBypassToken: driverCoords.geofenceBypassToken,
            });
        } catch (geofenceErr) {
            console.warn(
                `[noShowEnforcement] geofence calc failed for booking ${bookingId}:`,
                geofenceErr.message
            );
            geofence = {
                requiredRadiusMeters: 100,
                distanceMeters: null,
                withinGeofence: false,
                gpsRequired: false,
            };
        }

        const withinGeofence = geofence.withinGeofence === true;

        // Cash still to collect: no unattended delivery (the driver takes the order back).
        const unpaidCash =
            normalizedType === 'delivery' ? await this._unpaidCashAtDelivery(bookingId) : null;
        const unattendedOptions = unpaidCash?.blocked
            ? []
            : this._unattendedOptions(config, bookingData, normalizedType);

        let contacted = {
            smsSent: false,
            smsSentAt: null,
            smsCount: 0,
            callMade: false,
            callMadeAt: null,
            callCount: 0,
            hasContactedCustomer: false,
            latest: null,
        };
        try {
            const customerNotifyService = require("./customerNotifyService");
            contacted = await customerNotifyService.getContactSummary({
                bookingId,
                leg: normalizedType,
                attemptId: openAttempt.id,
            });
        } catch (contactErr) {
            console.warn(
                `[noShowEnforcement] contact summary failed for booking ${bookingId}:`,
                contactErr.message
            );
        }

        let failCompliance = {
            setId: null,
            version: null,
            requireAck: false,
            items: [],
        };
        try {
            const attemptFailInstructionService = require('./attemptFailInstructionService');
            const loadFailCompliance = () =>
                attemptFailInstructionService.getFailComplianceForAgent({
                    scope: normalizedType,
                    bookingId,
                    zoneId: bookingData.zoneId,
                });
            failCompliance = bookingData.zoneId != null
                ? await memoFor(
                      `failCompliance:${normalizedType}:${bookingData.zoneId}`,
                      STATIC_LOOKUP_MS,
                      loadFailCompliance
                  )
                : await loadFailCompliance();
        } catch (failInstrErr) {
            console.warn(
                `[noShowEnforcement] failCompliance for booking ${bookingId}:`,
                failInstrErr.message
            );
        }

        let failReasons = [];
        try {
            const attemptFailReasonService = require('./attemptFailReasonService');
            failReasons = await memoFor(
                `failReasons:${normalizedType}`,
                STATIC_LOOKUP_MS,
                () => attemptFailReasonService.listEnabledForAttemptType(normalizedType)
            );
        } catch (failReasonErr) {
            console.warn(
                `[noShowEnforcement] failReasons for booking ${bookingId}:`,
                failReasonErr.message
            );
        }

        return {
            bookingId,
            attemptType: normalizedType,
            attemptId: openAttempt.id,
            attemptNumber: openAttempt.attemptNumber,
            arrivedAt: openAttempt.arrivedAt,
            ...grace,
            withinGeofence: geofence.withinGeofence,
            distanceMeters: geofence.distanceMeters,
            requiredRadiusMeters: geofence.requiredRadiusMeters,
            gpsRequired: geofence.gpsRequired === true,
            geofenceBypassed: geofence.geofenceBypassed === true,
            canMarkFailed: grace.graceElapsed && withinGeofence,
            canMarkUnattended: withinGeofence,
            unattendedOptions,
            // New optional key: why unattended delivery is not offered (cash still to collect).
            unattendedBlockedReason: unpaidCash?.blocked ? unpaidCash.message : null,
            requirePhoto: Boolean(config?.requirePhoto),
            maxPickupAttempts: bookingData.maxPickupAttempts || 3,
            pickupAttemptCount: bookingData.pickupAttemptCount || 0,
            pickupRescheduleRequired: Boolean(
                bookingData.pickupRescheduleRequired
            ),
            deliveryAttemptCount: bookingData.deliveryAttemptCount || 0,
            feePreview: {
                amount: feePreview.feeAmount,
                currency: feePreview.currency,
                policyApplied: feePreview.policyApplied,
            },
            canComplete:
                normalizedType === 'pickup'
                    ? bookingData.bookingStatusId === PICKUP_ARRIVED_STATUS
                    : bookingData.bookingStatusId === DELIVERY_ARRIVED_STATUS,
            contacted,
            // Soft signal for app — not a hard block (yet)
            contactRecommendedBeforeFail: true,
            failCompliance,
            failReasons,
        };
    }

    async _releaseLegAfterFail(bookingId, attemptType, actorUserId) {
        try {
            const driverManagementService = require('./driverManagementService');
            return await driverManagementService.releaseLegAfterFailedAttempt({
                bookingId,
                attemptType,
                failedByUserId: actorUserId || null,
            });
        } catch (err) {
            console.error(`[noShowEnforcement] release ${attemptType} for booking ${bookingId}:`, err?.message || err);
            return { released: false };
        }
    }

    async _appendHistory(bookingId, statusId, date, time) {
        await bookingHistory.create({
            bookingId,
            bookingStatusId: statusId,
            date,
            time,
        });
    }

    async markAttemptFailed({
        bookingId,
        attemptType,
        reason,
        reasonId,
        reasonNote,
        driverLateMinutes = 0,
        driverLat,
        driverLng,
        geofenceBypassToken,
        wallClock,
        compliance,
        actorUserId,
    }) {
        const normalizedType = this._normalizeAttemptType(attemptType);
        const attemptFailReasonService = require('./attemptFailReasonService');
        const resolvedReason = await attemptFailReasonService.resolveForFail({
            reasonId,
            reasonNote,
            attemptType: normalizedType,
        });

        await assertDriverWithinCustomerRadius({
            bookingId,
            leg: normalizedType,
            driverLat,
            driverLng,
            geofenceBypassToken,
        });

        const attemptFailInstructionService = require('./attemptFailInstructionService');
        const bookingDataForCompliance = await this._loadBooking(bookingId);
        const complianceAck =
            await attemptFailInstructionService.validateFailComplianceAck({
                scope: normalizedType,
                compliance,
                bookingId,
                zoneId: bookingDataForCompliance.zoneId,
                requireAck: resolvedReason.requiresCompliance === true,
            });

        const bookingData = bookingDataForCompliance;
        const expectedStatus = this._expectedArrivedStatus(normalizedType);

        if (bookingData.bookingStatusId !== expectedStatus) {
            throw new ValidationError(
                `Cannot mark ${normalizedType} failed from current booking status`
            );
        }

        // The customer only has to be home from the start of their window: a driver who arrives
        // early waits (or comes back) instead of marking a no-show that may cost the customer a fee.
        // The admin can allow it outside the window (Runtime checks: noShowBypassEnabled).
        const openAttempt = await this.getOpenAttempt(bookingId, normalizedType);
        if (!openAttempt) {
            throw new ConflictError('No open attempt found. Mark Arrived first.');
        }
        const policyRecord = await this.resolveNoShowPolicy(bookingData);
        const grace = await this._graceState(
            bookingData,
            normalizedType,
            openAttempt.arrivedAt,
            resolveGraceMinutesOnSite(policyRecord?.noShowConfig)
        );
        if (!grace.graceElapsed) {
            throw new ValidationError(
                grace.waitMessage ||
                    `Grace period not elapsed. Wait ${grace.graceSecondsRemaining}s or ${grace.graceMinutes} minutes from arrival.`
            );
        }

        let contactedAtFail = {
            hasContactedCustomer: false,
            smsSent: false,
            callMade: false,
        };
        try {
            const customerNotifyService = require('./customerNotifyService');
            contactedAtFail = await customerNotifyService.getContactSummary({
                bookingId,
                leg: normalizedType,
                attemptId: openAttempt.id,
            });
        } catch (contactErr) {
            console.warn(
                `[noShowEnforcement] contact summary on fail for booking ${bookingId}:`,
                contactErr.message
            );
        }

        // "Bag not found" / "could not get in": the customer may only need to answer the phone.
        if (attemptFailReasonService.needsContactFirst(resolvedReason) && !contactedAtFail.hasContactedCustomer) {
            throw new ValidationError('Call or message the customer first. If they do not answer, choose this reason again.');
        }

        // Authoritative driver-lateness computed from the recorded arrival vs
        // the scheduled window — never trust the client's driverLateMinutes.
        const computedLateMinutes = await this._computeDriverLateMinutes(
            bookingData,
            normalizedType,
            openAttempt.arrivedAt
        );
        const effectiveLateMinutes = Math.max(
            parseInt(driverLateMinutes, 10) || 0,
            computedLateMinutes
        );

        const policyFee = await this.calculateNoShowFee({
            bookingData,
            attemptType: normalizedType,
            driverLateMinutes: effectiveLateMinutes,
            beforeWindow: grace.beforeWindow,
            policyRecord,
        });
        // Flag the booking as "driver was late" only when the policy actually
        // waived the fee for that reason — this keeps the customer's free
        // reschedule aligned with the admin's waiveFeeIfDriverLate toggle.
        // Too early is not the customer's fault either: no fee and a free reschedule.
        const driverArrivedLate = ['driver_late_waiver', 'before_window'].includes(policyFee.policyApplied);
        const feeResult = attemptFailReasonService.applyReasonToFee(
            policyFee,
            resolvedReason
        );

        await openAttempt.update({
            status: 'failed',
            failedAt: new Date(),
            failureReason: resolvedReason.displayReason,
            failureReasonId: resolvedReason.id,
            failureReasonCode: resolvedReason.code,
            failureReasonNote: resolvedReason.note,
            failureChargesFee: resolvedReason.chargesFee,
            driverLateMinutes: driverLateMinutes || null,
            feeAmount: feeResult.feeAmount,
            feeCurrency: feeResult.currency,
            feeWaived: feeResult.feeWaived,
            feeWaiveReason: feeResult.feeWaiveReason,
            noShowPolicyId: policyRecord?.id || openAttempt.noShowPolicyId,
        });

        try {
            const { recordComplianceEvent } = require('./agentComplianceService');
            const { getDriverGeofenceStatus } = require('../../utils/driverGeofence');
            let geoSnap = {};
            try {
                geoSnap = await getDriverGeofenceStatus({
                    bookingId,
                    leg: normalizedType,
                    driverLat,
                    driverLng,
                    geofenceBypassToken,
                });
            } catch (_) {
                /* ignore */
            }
            await recordComplianceEvent({
                bookingId,
                actorUserId: actorUserId || null,
                shopId: bookingData.agentId || bookingData.driverId,
                action: normalizedType === 'pickup' ? 'fail_pickup' : 'fail_delivery',
                withinGeofence: geoSnap.withinGeofence === true,
                overrideUsed: false,
                geofenceBypassedGlobal: geoSnap.geofenceBypassed === true,
                driverLat,
                driverLng,
                customerLat: geoSnap.customerLat,
                customerLng: geoSnap.customerLng,
                distanceMeters: geoSnap.distanceMeters,
                requiredRadiusMeters: geoSnap.requiredRadiusMeters,
                failInstructionSetId: complianceAck.setId,
                failInstructionSetVersion: complianceAck.version,
                acknowledgedItemSnapshot: complianceAck.snapshot,
            });
        } catch (compErr) {
            console.warn(
                '[noShowEnforcement] fail compliance event failed:',
                compErr?.message || compErr
            );
        }

        // Only the customer's own misses count toward the automatic cancellation: a driver who was
        // late, or a problem at the shop, must never cost the customer their order.
        const customersMiss = resolvedReason.chargesFee && !driverArrivedLate;

        // The last allowed pickup attempt cancels the order: its fee is taken together with the
        // refund of what was prepaid (settlePickupAttemptsExhausted, after the status change).
        const cancelsBooking =
            normalizedType === 'pickup' &&
            customersMiss &&
            (bookingData.pickupAttemptCount || 0) + 1 >= (bookingData.maxPickupAttempts || 3);

        let stripeCharge = { stripeChargeResult: null, stripeChargeError: null, stripeCharged: false };
        if (!cancelsBooking) {
            stripeCharge = await this._collectAttemptFee({
                bookingData,
                feeResult,
                attemptId: openAttempt.id,
                attemptType: normalizedType,
                actorUserId,
            });
        }

        let feeWithStripe = {
            ...feeResult,
            stripeCharged: stripeCharge.stripeCharged,
            stripeChargeError: stripeCharge.stripeChargeError,
            stripePaymentIntentId: stripeCharge.stripeChargeResult?.id || null,
        };
        const failReasonPayload = {
            id: resolvedReason.id,
            code: resolvedReason.code,
            label: resolvedReason.label,
            note: resolvedReason.note,
            chargesFee: resolvedReason.chargesFee,
            displayReason: resolvedReason.displayReason,
        };

        const accrued = this._roundMoney(
            (parseFloat(bookingData.noShowFeeAccrued) || 0) + feeResult.feeAmount
        );

        const historyDate = wallClock?.date;
        const historyTime = wallClock?.time;

        if (normalizedType === 'pickup') {
            const newPickupCount = (bookingData.pickupAttemptCount || 0) + (customersMiss ? 1 : 0);
            const maxAttempts = bookingData.maxPickupAttempts || 3;

            if (cancelsBooking) {
                await booking.update(
                    {
                        pickupAttemptCount: newPickupCount,
                        pickupRescheduleRequired: false,
                        noShowFeeAccrued: accrued,
                        bookingStatusId: CANCELLED_STATUS,
                    },
                    { where: { id: bookingId } }
                );
                syncLiveTrackingSafe(bookingId, CANCELLED_STATUS, 'pickup_attempts_exhausted');
                if (historyDate && historyTime) {
                    await this._appendHistory(bookingId, CANCELLED_STATUS, historyDate, historyTime);
                }

                // Give back what was prepaid minus this attempt's fee, release the card hold,
                // promotions and credit (never throws: the cancellation has happened).
                let settlement = null;
                try {
                    settlement = await this.settlePickupAttemptsExhausted({
                        bookingId,
                        attemptId: openAttempt.id,
                        actorUserId,
                    });
                } catch (settleErr) {
                    console.error(
                        `[noShow] refund after max pickup attempts failed for booking ${bookingId}:`,
                        settleErr?.message || settleErr
                    );
                    settlement = { errors: [settleErr?.message || String(settleErr)] };
                }
                // Audit + "settled" marker (a failed one shows on the admin's Missed pickup
                // refunds list for a retry). Never throws.
                await require('../Admin/missedPickupRefundService').recordAutoSettlement({
                    bookingId,
                    attemptId: openAttempt.id,
                    actorUserId,
                    settlement,
                });
                if (settlement?.feeCharge) {
                    feeWithStripe = {
                        ...feeWithStripe,
                        stripeCharged: settlement.feeCharge.stripeCharged,
                        stripeChargeError: settlement.feeCharge.stripeChargeError,
                        stripePaymentIntentId: settlement.feeCharge.stripeChargeResult?.id || null,
                    };
                }
                if (settlement?.errors?.length) {
                    notifyAdminAttemptEvent({
                        alertType: 'pickup_cancelled_refund_failed',
                        bookingData,
                        title: 'Refund after missed pickups needs attention',
                        body: `Order #${bookingData.orderTrackId || bookingData.id}: ${settlement.errors.join('; ')}`.slice(0, 500),
                        extra: { attemptType: 'pickup' },
                    });
                }

                const moneyText = await this._exhaustedMoneyText(settlement, feeResult);
                sendNotification(
                    bookingData.customerId,
                    'Pickup attempts exhausted',
                    `Your order was cancelled after ${maxAttempts} missed pickup attempts.${moneyText ? ` ${moneyText}` : ''}`,
                    {
                        bookingId,
                        attemptType: 'pickup',
                        feeAmount: feeResult.feeAmount,
                        refundAmount: settlement?.refundAmount || 0,
                        holdReleased: Boolean(settlement?.holdReleased),
                    }
                );
                await this._sendCustomerAttemptFailureEmail({
                    bookingData,
                    attemptType: 'pickup',
                    feeAmount: feeResult.feeAmount,
                    feeCurrency: feeResult.currency,
                    maxAttemptsReached: true,
                    extraText: moneyText,
                });

                const orderRef = bookingData.orderTrackId || bookingData.id;
                notifyAdminAttemptEvent({
                    alertType: 'pickup_cancelled',
                    bookingData,
                    title: 'Pickup cancelled — max attempts',
                    body: `Order #${orderRef} cancelled after ${maxAttempts} failed pickup attempts.`,
                    extra: { attemptType: 'pickup', pickupAttemptCount: newPickupCount },
                });

                return {
                    outcome: 'cancelled',
                    attemptId: openAttempt.id,
                    pickupAttemptCount: newPickupCount,
                    pickupRescheduleRequired: false,
                    maxPickupAttempts: maxAttempts,
                    fee: feeWithStripe,
                    failReason: failReasonPayload,
                    bookingStatusId: CANCELLED_STATUS,
                    contacted: contactedAtFail,
                    refund: settlement
                        ? {
                              refundAmount: settlement.refundAmount || 0,
                              feeRetainedFromPrepaid: settlement.feeRetainedFromPrepaid || 0,
                              holdReleased: Boolean(settlement.holdReleased),
                              currency: settlement.currency || null,
                              errors: settlement.errors || [],
                          }
                        : null,
                    message: 'Maximum pickup attempts reached. Booking cancelled.',
                };
            }

            await booking.update(
                {
                    pickupAttemptCount: newPickupCount,
                    pickupRescheduleRequired: true,
                    // No penalty on the customer's reschedule when the driver
                    // arrived after the scheduled pickup window.
                    pickupDriverLate: driverArrivedLate,
                    noShowFeeAccrued: accrued,
                    bookingStatusId: AWAITING_COLLECTION_STATUS,
                },
                { where: { id: bookingId } }
            );
            syncLiveTrackingSafe(bookingId, AWAITING_COLLECTION_STATUS, 'pickup_failed_reschedule');
            // The next try is on the customer's new slot: the job goes back to the shop
            // so the owner can give it to whoever is free then.
            const pickupRelease = await this._releaseLegAfterFail(bookingId, 'pickup', actorUserId);
            if (historyDate && historyTime) {
                await this._appendHistory(
                    bookingId,
                    AWAITING_COLLECTION_STATUS,
                    historyDate,
                    historyTime
                );
            }

            const words = failedVisitWords({
                attemptType: 'pickup',
                customersMiss,
                driverLate: driverArrivedLate,
                feeText: await this._feeText(feeResult),
                charged: Boolean(stripeCharge.stripeCharged),
            });
            sendNotification(
                bookingData.customerId,
                words.title,
                words.body,
                { bookingId, attemptType: 'pickup', feeAmount: feeResult.feeAmount }
            );
            await this._sendCustomerAttemptFailureEmail({
                bookingData,
                attemptType: 'pickup',
                feeAmount: feeResult.feeAmount,
                feeCurrency: feeResult.currency,
                maxAttemptsReached: false,
                words,
            });

            const orderRefPickup = bookingData.orderTrackId || bookingData.id;
            notifyAdminAttemptEvent({
                alertType: 'pickup_failed',
                bookingData,
                title: 'Pickup failed — reschedule needed',
                body: customersMiss
                    ? `Order #${orderRefPickup}: the customer was missed (${newPickupCount} of ${maxAttempts}; the last one cancels the order). Customer must reschedule.`
                    : `Order #${orderRefPickup}: not the customer's fault (${driverArrivedLate ? feeResult.feeWaiveReason || 'driver late' : resolvedReason.displayReason}). No charge. Customer must reschedule.`.slice(0, 500),
                extra: {
                    attemptType: 'pickup',
                    pickupAttemptCount: newPickupCount,
                    maxPickupAttempts: maxAttempts,
                },
            });
            if (!customersMiss) await this._alertRepeatedOwnFailures(bookingData, maxAttempts);

            return {
                outcome: 'reschedule_required',
                attemptId: openAttempt.id,
                jobReturnedToShop: pickupRelease.released,
                pickupAttemptCount: newPickupCount,
                pickupRescheduleRequired: true,
                maxPickupAttempts: maxAttempts,
                fee: feeWithStripe,
                failReason: failReasonPayload,
                bookingStatusId: AWAITING_COLLECTION_STATUS,
                contacted: contactedAtFail,
                message: pickupRelease.released
                    ? 'Pickup failed. The order is back with the shop until the customer picks a new time.'
                    : 'Pickup failed. Booking returned to Awaiting Collection for retry.',
            };
        }

        // Delivery fails are unlimited (no maxDeliveryAttempts). Pickup uses maxPickupAttempts.
        const newDeliveryCount = (bookingData.deliveryAttemptCount || 0) + 1;
        await booking.update(
            {
                deliveryAttemptCount: newDeliveryCount,
                noShowFeeAccrued: accrued,
                bookingStatusId: DELIVERY_FAILED_STATUS,
            },
            { where: { id: bookingId } }
        );
        syncLiveTrackingSafe(bookingId, DELIVERY_FAILED_STATUS, 'delivery_failed');
        const deliveryRelease = await this._releaseLegAfterFail(bookingId, 'delivery', actorUserId);
        if (historyDate && historyTime) {
            await this._appendHistory(bookingId, DELIVERY_FAILED_STATUS, historyDate, historyTime);
        }

        // The order goes back to the shop; tell the customer whose fault it was and what it costs.
        const deliveryWords = failedVisitWords({
            attemptType: 'delivery',
            customersMiss,
            driverLate: driverArrivedLate,
            feeText: await this._feeText(feeResult),
            charged: Boolean(stripeCharge.stripeCharged),
        });
        sendNotification(
            bookingData.customerId,
            deliveryWords.title,
            deliveryWords.body,
            {
                bookingId,
                attemptType: 'delivery',
                feeAmount: feeResult.feeAmount,
                feeCharged: Boolean(stripeCharge.stripeCharged),
            }
        );
        await this._sendCustomerAttemptFailureEmail({
            bookingData,
            attemptType: 'delivery',
            feeAmount: feeResult.feeAmount,
            feeCurrency: feeResult.currency,
            maxAttemptsReached: false,
            words: deliveryWords,
        });

        const orderRefDelivery = bookingData.orderTrackId || bookingData.id;
        notifyAdminAttemptEvent({
            alertType: 'delivery_failed',
            bookingData,
            title: 'Delivery failed — reschedule needed',
            body: `Order #${orderRefDelivery}: delivery attempt failed${customersMiss ? '' : `, not the customer's fault (${driverArrivedLate ? feeResult.feeWaiveReason || 'driver late' : resolvedReason.displayReason})`}. Customer must reschedule delivery.`.slice(0, 500),
            extra: {
                attemptType: 'delivery',
                deliveryAttemptCount: newDeliveryCount,
            },
        });

        return {
            outcome: 'delivery_failed',
            attemptId: openAttempt.id,
            jobReturnedToShop: deliveryRelease.released,
            deliveryAttemptCount: newDeliveryCount,
            fee: feeWithStripe,
            failReason: failReasonPayload,
            bookingStatusId: DELIVERY_FAILED_STATUS,
            contacted: contactedAtFail,
            message: deliveryRelease.released
                ? 'Delivery failed. The order is back with the shop until the customer picks a new time.'
                : 'Delivery failed. Customer must reschedule delivery.',
        };
    }

    async markAttemptUnattended({
        bookingId,
        attemptType,
        method,
        driverUserId,
        driverLat,
        driverLng,
        geofenceBypassToken,
        wallClock,
    }) {
        const normalizedType = this._normalizeAttemptType(attemptType);

        await assertDriverWithinCustomerRadius({
            bookingId,
            leg: normalizedType,
            driverLat,
            driverLng,
            geofenceBypassToken,
        });

        const bookingData = await this._loadBooking(bookingId);
        const expectedStatus = this._expectedArrivedStatus(normalizedType);

        if (bookingData.bookingStatusId !== expectedStatus) {
            throw new ValidationError(
                `Cannot complete unattended ${normalizedType} from current booking status`
            );
        }

        const openAttempt = await this.getOpenAttempt(bookingId, normalizedType);
        if (!openAttempt) {
            throw new ConflictError('No open attempt found. Mark Arrived first.');
        }

        if (normalizedType === 'delivery') {
            const unpaidCash = await this._unpaidCashAtDelivery(bookingId);
            if (unpaidCash.blocked) {
                throw new ValidationError(unpaidCash.message, {
                    code: 'UNATTENDED_CASH_DUE',
                    bookingId: Number(bookingId),
                    amountDueNow: unpaidCash.amountDueNow,
                });
            }
        }

        const policyRecord = await this.resolveNoShowPolicy(bookingData);
        const config = policyRecord?.noShowConfig;
        const allowed = this._unattendedOptions(config, bookingData, normalizedType);
        const normalizedMethod = String(method || '').trim();

        if (!allowed.some((o) => o.method === normalizedMethod)) {
            throw new ValidationError('Unattended method not allowed by policy or customer instructions');
        }

        if (config?.requirePhoto) {
            const proofCount = await proofOfDeliveries.count({
                where: {
                    bookingId,
                    userId: driverUserId,
                    deliveryType: normalizedType === 'pickup' ? 'pickUp' : 'dropOff',
                },
            });
            if (proofCount < 1) {
                throw new ValidationError('Photo proof is required before unattended completion');
            }
        }

        await openAttempt.update({
            status: 'unattended',
            completedAt: new Date(),
            unattendedMethod: normalizedMethod,
            feeAmount: 0,
            feeWaived: true,
            feeWaiveReason: 'Unattended completion',
        });

        const historyDate = wallClock?.date;
        const historyTime = wallClock?.time;
        const nextStatus =
            normalizedType === 'pickup' ? PICKUP_SUCCESS_STATUS : 17;

        await booking.update(
            { bookingStatusId: nextStatus },
            { where: { id: bookingId } }
        );
        syncLiveTrackingSafe(bookingId, nextStatus, 'unattended_complete');

        // Same leg snapshot as the attended pickup/delivery endpoints: who
        // completed the leg and when (staff activity, punctuality, the invoice
        // payment window and the performance dashboard all read it).
        try {
            const { recordLegCompletion } = require('../../utils/legCompletion');
            await recordLegCompletion({
                bookingId,
                leg: normalizedType,
                actorUserId: driverUserId,
            });
        } catch (err) {
            console.warn('[markAttemptUnattended] legCompletion failed:', err?.message || err);
        }

        if (historyDate && historyTime) {
            if (normalizedType === 'pickup') {
                await bookingHistory.bulkCreate([
                    {
                        bookingId,
                        bookingStatusId: 6,
                        date: historyDate,
                        time: historyTime,
                    },
                    {
                        bookingId,
                        bookingStatusId: PICKUP_SUCCESS_STATUS,
                        date: historyDate,
                        time: historyTime,
                    },
                ]);
            } else {
                await this._appendHistory(bookingId, nextStatus, historyDate, historyTime);
            }
        }

        sendNotification(
            bookingData.customerId,
            normalizedType === 'pickup' ? 'Pickup completed (unattended)' : 'Delivery completed (unattended)',
            normalizedType === 'pickup'
                ? 'Your laundry was collected as per your instructions.'
                : 'Your laundry was delivered as per your instructions.',
            { bookingId, attemptType: normalizedType, method: normalizedMethod }
        );

        // Delivered: the same steps as a handed-over delivery (cashback, discount credit,
        // shop wallet credit, review request) — they used to be skipped here.
        let postDelivery = null;
        if (normalizedType === 'delivery') {
            postDelivery = await require('./postDeliveryService').runPostDeliverySteps(bookingId, {
                customerId: bookingData.customerId,
                orderTrackId: bookingData.orderTrackId,
                logTag: 'markAttemptUnattended',
            });
        }

        return {
            outcome: 'unattended_success',
            attemptId: openAttempt.id,
            bookingStatusId: nextStatus,
            method: normalizedMethod,
            ...(postDelivery ? { shopWalletCredited: Boolean(postDelivery.wallet?.credited) } : {}),
        };
    }

    _normalizeDatePart(dateValue) {
        if (!dateValue) return null;
        if (typeof dateValue === 'string' && dateValue.length >= 10) {
            return dateValue.slice(0, 10);
        }
        if (dateValue instanceof Date && !Number.isNaN(dateValue.getTime())) {
            return moment.utc(dateValue).format('YYYY-MM-DD');
        }
        return String(dateValue).slice(0, 10);
    }

    _normalizeTimePart(timeValue) {
        if (!timeValue) return null;
        const raw = String(timeValue).trim();
        if (/^\d{1,2}:\d{2}:\d{2}$/.test(raw)) return raw;
        if (/^\d{1,2}:\d{2}$/.test(raw)) return `${raw}:00`;
        return raw;
    }

    async rescheduleAfterFail({ bookingId, attemptType, schedule, wallClock }) {
        const normalizedType = this._normalizeAttemptType(attemptType);
        const bookingData = await this._loadBooking(bookingId);

        if (normalizedType === 'pickup') {
            if (bookingData.bookingStatusId !== AWAITING_COLLECTION_STATUS) {
                throw new ValidationError(
                    'Pickup can only be rescheduled when booking is Awaiting Collection (status 3)'
                );
            }

            const collectionDate = this._normalizeDatePart(schedule.collectionDate);
            const collectionTimeFrom = this._normalizeTimePart(schedule.collectionTimeFrom);
            const collectionTimeTo = this._normalizeTimePart(schedule.collectionTimeTo);
            const deliveryDate = this._normalizeDatePart(schedule.deliveryDate);
            const deliveryTimeFrom = this._normalizeTimePart(schedule.deliveryTimeFrom);
            const deliveryTimeTo = this._normalizeTimePart(schedule.deliveryTimeTo);

            if (!collectionDate || !collectionTimeFrom || !collectionTimeTo) {
                throw new ValidationError('collectionDate, collectionTimeFrom and collectionTimeTo are required');
            }
            if (!deliveryDate || !deliveryTimeFrom || !deliveryTimeTo) {
                throw new ValidationError('deliveryDate, deliveryTimeFrom and deliveryTimeTo are required');
            }

            await booking.update(
                {
                    collectionDate,
                    collectionTimeFrom,
                    collectionTimeTo,
                    deliveryDate,
                    deliveryTimeFrom,
                    deliveryTimeTo,
                    bookingStatusId: AWAITING_COLLECTION_STATUS,
                    pickupRescheduleRequired: false,
                },
                { where: { id: bookingId } }
            );

            if (wallClock?.date && wallClock?.time) {
                await this._appendHistory(
                    bookingId,
                    AWAITING_COLLECTION_STATUS,
                    wallClock.date,
                    wallClock.time
                );
            }

            sendNotification(
                bookingData.customerId,
                'Pickup rescheduled',
                'Your pickup slot has been updated after a missed attempt.',
                { bookingId }
            );

            return {
                outcome: 'pickup_rescheduled',
                bookingStatusId: AWAITING_COLLECTION_STATUS,
                schedule: {
                    collectionDate,
                    collectionTimeFrom,
                    collectionTimeTo,
                    deliveryDate,
                    deliveryTimeFrom,
                    deliveryTimeTo,
                },
            };
        }

        if (bookingData.bookingStatusId !== DELIVERY_FAILED_STATUS) {
            throw new ValidationError(
                'Delivery can only be rescheduled when booking is Delivery Failed (status 15)'
            );
        }

        const deliveryDate = this._normalizeDatePart(schedule.deliveryDate);
        const deliveryTimeFrom = this._normalizeTimePart(schedule.deliveryTimeFrom);
        const deliveryTimeTo = this._normalizeTimePart(schedule.deliveryTimeTo);

        if (!deliveryDate || !deliveryTimeFrom || !deliveryTimeTo) {
            throw new ValidationError('deliveryDate, deliveryTimeFrom and deliveryTimeTo are required');
        }

        await booking.update(
            {
                deliveryDate,
                deliveryTimeFrom,
                deliveryTimeTo,
                bookingStatusId: READY_FOR_DELIVERY_STATUS,
            },
            { where: { id: bookingId } }
        );

        if (wallClock?.date && wallClock?.time) {
            await this._appendHistory(
                bookingId,
                READY_FOR_DELIVERY_STATUS,
                wallClock.date,
                wallClock.time
            );
        }

        sendNotification(
            bookingData.customerId,
            'Delivery rescheduled',
            'Your delivery slot has been updated after a failed attempt.',
            { bookingId }
        );

        return {
            outcome: 'delivery_rescheduled',
            bookingStatusId: READY_FOR_DELIVERY_STATUS,
            schedule: { deliveryDate, deliveryTimeFrom, deliveryTimeTo },
        };
    }
}

module.exports = new NoShowEnforcementService();
module.exports.failedVisitWords = failedVisitWords;
