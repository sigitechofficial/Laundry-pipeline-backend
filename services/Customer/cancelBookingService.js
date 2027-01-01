const {
    booking,
    cancelBooking,
    bookingAttempt,
    bookingReschedule,
    users,
    policy,
    cancellationPolicyConfig,
    bookingHistory,
    wallet,
    billingDetails,
    tip,
    reason,
    addressDb,
} = require('../../models');
const { resolveCancelReasonId } = require('../../utils/cancelReason');
const {
    notifyShopOfCustomerCancellation,
    notifyShopOfAdminCancellation,
    adminCancelCustomerMessage,
} = require('../../utils/bookingCancelNotify');
const { sendEvent } = require('../../socket_io');
const { sendNotification } = require('../../utils/notification');
const { Op } = require('sequelize');

const { zoneCurrencyCode, bookingCurrencyCode } = require('../../utils/zoneCurrency');
const { cancelFeeAfterMissedPickups } = require('../../utils/missedPickupFee');
const { TRIP_PHASES } = require('../../utils/reschedulePhase');
const { driverLateness } = require('../shared/driverLatenessService');
const { snapshotPolicy } = require('../../utils/bookingPolicyAttach');
const moment = require('moment-timezone');
const {
    chargeOffSession,
    refundPaymentIntent,
    cancelPaymentIntent,
    getIntent,
    updatePaymentIntentPresentation,
} = require('../../controllers/stripe');
const {
    buildStripeChargePresentation,
    buildStripeRefundPresentation,
} = require('../../utils/stripePaymentMetadata');
const { getPickupChargeAmount } = require('../../utils/invoicePrepaidDeduction');
const activePoliciesService = require('../Admin/activePoliciesService');

const { resolveBookingOperationalTimeZone } = require('../../utils/countryTimeZone');
const { 
    ValidationError, 
    NotFoundError, 
    ConflictError 
} = require('../../middlewares/universalErrorHandler');

/**
 * Customer Booking Cancellation Service
 * Handles booking cancellations with cancellation policy enforcement
 */
class CancelBookingService {
    _getStoredDatePart(dateValue, fieldName) {
        if (typeof dateValue === 'string' && dateValue.length >= 10) {
            return dateValue.slice(0, 10);
        }

        if (dateValue instanceof Date && !Number.isNaN(dateValue.getTime())) {
            const year = dateValue.getFullYear();
            const month = String(dateValue.getMonth() + 1).padStart(2, '0');
            const day = String(dateValue.getDate()).padStart(2, '0');
            return `${year}-${month}-${day}`;
        }

        throw new ValidationError(`${fieldName} must be a valid date`);
    }

    /**
     * Prepaid amount captured at pickup (upfront + service fee + tip).
     */
    resolvePrepaidChargedAmount(bookingData) {
        const billing = bookingData.billingDetail || {};
        const tips = Array.isArray(bookingData.tips) ? bookingData.tips : [];
        const tipTotal = tips.reduce(
            (sum, t) => sum + (parseFloat(t.amount) || 0),
            0
        );
        const fromBilling = getPickupChargeAmount(
            billing.upfrontAmount,
            billing.serviceCharge,
            tipTotal
        );
        if (fromBilling > 0) {
            return fromBilling;
        }
        const orderAmount = parseFloat(bookingData.orderAmount) || 0;
        return orderAmount > 0 ? orderAmount : 0;
    }

    /**
     * Where the money of a cancelled card order goes (pure). The booking payment was paid by
     * customer credit (billingDetails.creditAtBooking) and the card, so a fee kept from it comes
     * off the card part first, then the credit; what is left goes back the way it came.
     * Not captured yet (card hold only): nothing was taken, so the hold is released, all the
     * credit goes back and the fee is charged on its own.
     * @param {{ booking: object, fee: number, retained?: number }} p retained = the part of the
     *   fee kept from the booking payment when the caller already decided it (default: up to all)
     * @returns {{ total, credit, card, captured, feeFromCard, feeFromCredit, refundToCard, creditReturned }}
     */
    splitCancelMoney({ booking: b, fee = 0, retained = null }) {
        const round = (n) => Math.round((Number(n) || 0) * 100) / 100;
        const isCash = (b.paymentType || 'card') === 'cash';
        const total = isCash ? 0 : round(this.resolvePrepaidChargedAmount(b));
        const credit = isCash ? 0 : Math.min(total, Math.max(0, round(b.billingDetail?.creditAtBooking)));
        const card = round(total - credit);
        const captured = Boolean(b.paymentConfirmed) && !isCash;
        const keep = captured ? Math.min(total, Math.max(0, round(retained == null ? fee : retained))) : 0;
        const feeFromCard = Math.min(card, keep);
        const feeFromCredit = round(keep - feeFromCard);
        return {
            total,
            credit,
            card,
            captured,
            feeFromCard,
            feeFromCredit,
            refundToCard: captured ? round(card - feeFromCard) : 0,
            creditReturned: round(credit - feeFromCredit),
        };
    }

    /**
     * Off-session cancel fee to charge on the saved card.
     * Hold-only: full policy fee. Captured + fee > prepaid: remaining (fee − prepaid).
     */
    resolveSeparateCancelChargeAmount(
        cancellationCharge,
        prepaidAlreadyCaptured,
        prepaidCharged
    ) {
        const fee = parseFloat(cancellationCharge) || 0;
        const prepaid = parseFloat(prepaidCharged) || 0;
        if (fee <= 0) {
            return 0;
        }
        if (!prepaidAlreadyCaptured) {
            return parseFloat(fee.toFixed(2));
        }
        if (prepaid > 0 && fee > prepaid) {
            return parseFloat((fee - prepaid).toFixed(2));
        }
        return 0;
    }

    /**
     * Charge cancellation fee (full or remaining) via Stripe off-session.
     */
    async attemptCancellationFeeCharge(
        customerId,
        bookingData,
        chargeAmount,
        currency,
        totalCancellationFee,
        extraPresentation = {}
    ) {
        if (!chargeAmount || chargeAmount <= 0) {
            return { stripeChargeResult: null, stripeChargeError: null };
        }

        const savedPaymentMethodId = bookingData.paymentMethodId;
        if (!savedPaymentMethodId) {
            return {
                stripeChargeResult: null,
                stripeChargeError: 'No saved payment method found for this booking',
            };
        }

        const customerData = await users.findOne({
            where: { id: customerId },
            attributes: [
                'id',
                'firstName',
                'lastName',
                'email',
                'stripeCustomerId',
            ],
        });

        if (!customerData?.stripeCustomerId) {
            return {
                stripeChargeResult: null,
                stripeChargeError: 'No Stripe customer ID found for this customer',
            };
        }

        try {
            const idempotencyKey = `cancel-booking-${bookingData.id}-customer-${customerId}-fee`;
            const stripePresentation = buildStripeChargePresentation({
                chargeType: 'cancellation_fee',
                bookingId: bookingData.id,
                orderTrackId: bookingData.orderTrackId,
                amount: chargeAmount,
                currency: currency || (await zoneCurrencyCode(bookingData.zoneId)),
                paymentType: bookingData.paymentType || 'card',
                customer: customerData,
                agent: {},
                zoneId: bookingData.zoneId,
                laundryShopId: bookingData.laundryShopId,
                extra: {
                    totalCancellationFee: String(totalCancellationFee),
                    ...extraPresentation,
                },
            });
            const stripeChargeResult = await chargeOffSession(
                chargeAmount,
                customerData.stripeCustomerId,
                savedPaymentMethodId,
                idempotencyKey,
                stripePresentation
            );
            console.log(
                `✅ Cancellation charge of ${chargeAmount} ${currency} charged to customer ${customerId} for booking ${bookingData.id}`
            );
            return { stripeChargeResult, stripeChargeError: null };
        } catch (chargeErr) {
            console.error(
                `❌ Failed to charge cancellation fee for booking ${bookingData.id}:`,
                chargeErr.message
            );
            return { stripeChargeResult: null, stripeChargeError: chargeErr.message };
        }
    }

    /**
     * Cancel a booking with policy-based charge calculation
     * @param {number} bookingId - Booking ID to cancel
     * @param {number} customerId - Customer ID requesting cancellation
     * @param {number} reasonId - Optional reason ID
     * @param {string} reasonText - Cancellation reason text
     * @returns {Object} Cancellation result with charges
     */
    async cancelCustomerBooking(bookingId, customerId, reasonId = null, reasonText) {
        // Step 1: Fetch booking details
        const bookingData = await booking.findOne({
            where: {
                id: bookingId,
                customerId: customerId
            },
            attributes: [
                'id', 
                'customerId', 
                'bookingStatusId', 
                'zoneId',
                'operationalTimeZone',
                'cancellationPolicyId',
                'policySnapshot',
                'collectionDate', 
                'collectionTimeFrom',
                'collectionTimeTo',
                'pickupRescheduleRequired',
                'noShowPolicyId',
                'orderAmount',
                'paymentConfirmed',
                'paymentMethodId',
                'paymentIntentId',
                'orderTrackId',
                'paymentType',
                'laundryShopId',
                'adminAssignedShopId',
                'driverId',
                'createdAt'
            ],
            include: [
                {
                    model: billingDetails,
                    as: 'billingDetail',
                    required: false,
                    attributes: ['upfrontAmount', 'serviceCharge', 'total', 'paymentStatus', 'creditAtBooking'],
                },
                {
                    model: tip,
                    as: 'tips',
                    required: false,
                    attributes: ['id', 'amount'],
                },
            ],
        });

        if (!bookingData) {
            throw new NotFoundError("Booking not found or you don't have permission to cancel this booking");
        }

        // Step 1b: Validate the optional reason before anything has a side effect (hold
        // release, cancellation fee). An unknown id used to fail the final INSERT after those.
        reasonId = await resolveCancelReasonId(
            reasonId,
            (id) => reason.findByPk(id, { attributes: ['id'] }),
            (message) => new ValidationError(message)
        );

        // Step 2: Check if booking is in Processing (Status 11)
        if (bookingData.bookingStatusId === 11) {
            throw new ValidationError("Cannot cancel booking. Items are currently being processed at the facility");
        }

        // Step 3: Check if booking is already cancelled
        if (bookingData.bookingStatusId === 19) {
            throw new ConflictError("This booking has already been cancelled");
        }

        // Step 4: Check if booking is completed
        if ([16, 17].includes(bookingData.bookingStatusId)) {
            throw new ValidationError("Cannot cancel completed bookings");
        }

        // Step 4b: No customer cancel once invoice is generated (status 10+) or later workflow stages
        if (bookingData.bookingStatusId >= 10) {
            if (bookingData.bookingStatusId === 10) {
                throw new ValidationError(
                    "Cannot cancel booking. Invoice has already been generated"
                );
            }
            throw new ValidationError("Cannot cancel booking at this stage");
        }

        // Step 5: Use snapshotted policy when present, otherwise zone/global active policy
        const activeCancellationPolicy = await this.resolveCancellationPolicy(bookingData);

        // Fee % base = prepaid bill (upfront + service fee + tip), even before capture.
        // Refund base = only amount actually captured (paymentConfirmed).
        const feeBaseAmount = this.resolvePrepaidChargedAmount(bookingData);
        const prepaidCharged = bookingData.paymentConfirmed ? feeBaseAmount : 0;
        const cancellationDetails = await this.calculateCancellationCharge(
            bookingData,
            activeCancellationPolicy,
            customerId,
            prepaidCharged,
            feeBaseAmount
        );

        // How the fee and the refund fall on the card and on the customer's credit.
        const split = this.splitCancelMoney({
            booking: bookingData,
            fee: cancellationDetails.cancellationCharge,
        });

        // Step 7a: Release uncaptured authorization hold (placed at booking)
        // before any separate cancel-fee charge. Captured payments use refund instead.
        let authHoldRelease = null;
        let authHoldReleaseError = null;
        if (
            bookingData.paymentIntentId &&
            !bookingData.paymentConfirmed &&
            (bookingData.paymentType || 'card') !== 'cash'
        ) {
            try {
                const intent = await getIntent(bookingData.paymentIntentId);
                if (intent?.status === 'requires_capture') {
                    authHoldRelease = await cancelPaymentIntent(
                        bookingData.paymentIntentId,
                        {
                            cancellation_reason: 'requested_by_customer',
                            idempotencyKey: `cancel-release-hold-${bookingId}`,
                        }
                    );
                    console.log(
                        `✅ Released auth hold ${bookingData.paymentIntentId} for cancelled booking ${bookingId}`
                    );
                } else if (intent?.status === 'canceled') {
                    authHoldRelease = {
                        id: bookingData.paymentIntentId,
                        status: 'canceled',
                        alreadyCanceled: true,
                    };
                } else if (intent?.status === 'succeeded') {
                    // Unexpected for paymentConfirmed=false — leave for refund path if flags catch up
                    console.warn(
                        `⚠️ Booking ${bookingId} has succeeded PI but paymentConfirmed=false`
                    );
                }
            } catch (holdErr) {
                authHoldReleaseError = holdErr.message;
                console.error(
                    `❌ Failed to release auth hold for booking ${bookingId}:`,
                    holdErr.message
                );
            }
        }

        // Step 7b: Off-session cancel fee — full fee (hold-only) or remaining (captured + fee > prepaid).
        const prepaidAlreadyCaptured =
            Boolean(bookingData.paymentConfirmed) &&
            // Paid fully with credit: there is no card payment, but the booking was paid.
            (Boolean(bookingData.paymentIntentId) || split.credit > 0);
        const separateCancelChargeAmount = this.resolveSeparateCancelChargeAmount(
            cancellationDetails.cancellationCharge,
            prepaidAlreadyCaptured,
            prepaidCharged
        );
        const prepaidRetainedAsFee =
            prepaidAlreadyCaptured && cancellationDetails.cancellationCharge > 0
                ? parseFloat(
                      Math.min(
                          prepaidCharged,
                          cancellationDetails.cancellationCharge
                      ).toFixed(2)
                  )
                : 0;

        let stripeChargeResult = null;
        let stripeChargeError = null;
        const isCardPayment = (bookingData.paymentType || 'card') !== 'cash';

        if (separateCancelChargeAmount > 0 && isCardPayment) {
            const chargeOutcome = await this.attemptCancellationFeeCharge(
                customerId,
                bookingData,
                separateCancelChargeAmount,
                cancellationDetails.currency,
                cancellationDetails.cancellationCharge,
                prepaidRetainedAsFee > 0
                    ? {
                          prepaidRetainedAsFee: String(prepaidRetainedAsFee),
                          feeComponent: 'remaining_after_prepaid_retained',
                      }
                    : {}
            );
            stripeChargeResult = chargeOutcome.stripeChargeResult;
            stripeChargeError = chargeOutcome.stripeChargeError;
        }

        // Step 8: Create cancellation record, with what happened to the fee. A fee that could not
        // be taken (card declined, no saved card, cash order) is recorded as owed, never dropped.
        const feeRecord = this.describeCancellationFee({
            fee: cancellationDetails.cancellationCharge,
            separate: separateCancelChargeAmount,
            isCardPayment,
            charged: stripeChargeResult !== null,
            chargeError: stripeChargeError,
        });
        const cancelRow = await cancelBooking.create({
            bookingId: bookingId,
            reasonId: reasonId,
            reasonText: reasonText,
            userId: customerId,
            feeAmount: cancellationDetails.cancellationCharge || 0,
            feeCurrency: cancellationDetails.currency || null,
            ...feeRecord,
        });
        // Not collected now (cash order, no card, declined card): the customer owes it to this
        // order's shop and it is added to their next bill (services/outstandingFeeService.js).
        if (feeRecord.feeStatus === 'owed' && Number(feeRecord.feeOwed) > 0) {
            await require('../outstandingFeeService').recordUnpaidFee({
                feeType: 'cancellation',
                sourceRefId: cancelRow.id,
                bookingId,
                amount: feeRecord.feeOwed,
                currency: cancellationDetails.currency,
                detail: cancellationDetails.reason,
                actorType: 'customer',
                actorId: customerId,
            });
        }
        // Fee taken by card (charged now and / or kept from the upfront payment): the platform
        // holds it; the order's shop gets its share (admin owes it, paid with its payout).
        {
            const chargedNow = stripeChargeResult !== null ? Number(separateCancelChargeAmount) || 0 : 0;
            const keptFromPrepaid = Number(prepaidRetainedAsFee) || 0;
            const ofs = require('../outstandingFeeService');
            if (feeRecord.feeStatus === 'owed') {
                // The unpaid rest is the row above; the part kept from the upfront payment gets its own row.
                if (keptFromPrepaid > 0) {
                    await ofs.recordChargedFee({
                        feeType: 'cancellation', sourceRefId: -cancelRow.id, bookingId,
                        amount: keptFromPrepaid, currency: cancellationDetails.currency,
                        detail: 'kept from the upfront card payment', actorType: 'customer', actorId: customerId,
                    });
                }
            } else if (chargedNow + keptFromPrepaid > 0) {
                await ofs.recordChargedFee({
                    feeType: 'cancellation', sourceRefId: cancelRow.id, bookingId,
                    amount: chargedNow + keptFromPrepaid, currency: cancellationDetails.currency,
                    detail: cancellationDetails.reason,
                    paymentIntentId: stripeChargeResult?.id || null,
                    actorType: 'customer', actorId: customerId,
                });
            }
        }

        // Step 9: Cancel booking; attach cancellation policy only when a real policy exists
        const cancelPayload = { bookingStatusId: 19 };
        if (activeCancellationPolicy?.id) {
            cancelPayload.cancellationPolicyId = activeCancellationPolicy.id;
        }
        await booking.update(cancelPayload, { where: { id: bookingId } });
        // Give back the promotions and credit this booking held, less a fee kept from the credit.
        const creditBack = await this.returnBookingCredit(bookingId, split, 'Cancelled by customer');
        const { currencySymbolOf, warmCurrencySymbols } = require('../../utils/currencySymbols');
        await warmCurrencySymbols(); // the text below says "£", not "GBP"

        // Close any active live-tracking session (non-blocking)
        try {
            const { syncLiveTrackingForBookingStatus } = require('../../utils/liveTrackingRtdb');
            syncLiveTrackingForBookingStatus(bookingId, 19, { reason: 'cancelled' }).catch(() => {});
        } catch (_) { /* ignore */ }

        // Step 9b: Tell the shop owner and driver so they drop the job (socket + push).
        // Not awaited: a slow push must not hold up the customer's response; never throws.
        notifyShopOfCustomerCancellation(bookingData, {
            findShopOwnerUserId: async (addressId) =>
                (await addressDb.findOne({ where: { id: addressId }, attributes: ['userId'] }))?.userId ?? null,
            sendEvent,
            sendNotification,
        });

        // Step 10: Create booking history entry on the booking's operational wall clock
        const cancellationMoment = moment.tz(await resolveBookingOperationalTimeZone(bookingData));
        await bookingHistory.create({
            bookingId: bookingId,
            bookingStatusId: 19,
            date: cancellationMoment.format('YYYY-MM-DD'),
            time: cancellationMoment.format('HH:mm:ss')
        });

        // Step 11: Stripe refund of prepaid (when card was charged at pickup) + wallet ledger
        let refundDetails = null;
        let stripeRefundError = null;
        let stripeDescriptionError = null;

        if (
            bookingData.paymentConfirmed &&
            bookingData.paymentIntentId &&
            split.refundToCard > 0 &&
            (bookingData.paymentType || 'card') !== 'cash'
        ) {
            try {
                const customerForStripe = await users.findOne({
                    where: { id: customerId },
                    attributes: ['id', 'firstName', 'lastName', 'email', 'stripeCustomerId'],
                });
                const refundPresentation = buildStripeRefundPresentation({
                    bookingId,
                    orderTrackId: bookingData.orderTrackId,
                    amountRefunded: split.refundToCard,
                    feeRetained: split.feeFromCard,
                    currency: cancellationDetails.currency,
                    customer: customerForStripe || { id: customerId },
                });
                refundDetails = await this.processRefund(
                    customerId,
                    bookingId,
                    split.refundToCard,
                    cancellationDetails.currency,
                    bookingData.paymentIntentId,
                    bookingData.orderTrackId,
                    refundPresentation
                );
            } catch (refundErr) {
                stripeRefundError = refundErr.message;
                console.error(
                    `❌ Failed to refund booking ${bookingId}:`,
                    refundErr.message
                );
            }
        } else if (
            bookingData.paymentConfirmed &&
            bookingData.paymentIntentId &&
            split.refundToCard <= 0 &&
            cancellationDetails.cancellationCharge > 0 &&
            (bookingData.paymentType || 'card') !== 'cash'
        ) {
            try {
                const customerForStripe = await users.findOne({
                    where: { id: customerId },
                    attributes: ['id', 'firstName', 'lastName', 'email', 'stripeCustomerId'],
                });
                const retainedPresentation = buildStripeRefundPresentation({
                    bookingId,
                    orderTrackId: bookingData.orderTrackId,
                    amountRefunded: 0,
                    feeRetained: split.credit > 0 ? split.feeFromCard : cancellationDetails.cancellationCharge,
                    currency: cancellationDetails.currency,
                    customer: customerForStripe || { id: customerId },
                });
                await updatePaymentIntentPresentation(
                    bookingData.paymentIntentId,
                    retainedPresentation,
                    { mergeMetadata: true }
                );
            } catch (descErr) {
                stripeDescriptionError = descErr.message;
                console.warn(
                    `⚠️ Failed to update Stripe description for booking ${bookingId}:`,
                    descErr.message
                );
            }
        } else if (
            bookingData.paymentConfirmed &&
            split.refundToCard > 0 &&
            !bookingData.paymentIntentId
        ) {
            // No PaymentIntent — keep wallet credit ledger only
            try {
                refundDetails = await this.processWalletRefundOnly(
                    customerId,
                    bookingId,
                    split.refundToCard,
                    cancellationDetails.currency
                );
            } catch (walletErr) {
                stripeRefundError = walletErr.message;
                console.error(
                    `❌ Failed wallet refund ledger for booking ${bookingId}:`,
                    walletErr.message
                );
            }
        }

        return {
            bookingId: bookingId,
            status: 'cancelled',
            cancellationCharge: cancellationDetails.cancellationCharge,
            currency: cancellationDetails.currency,
            refundAmount: cancellationDetails.refundAmount,
            feeBaseAmount: cancellationDetails.feeBaseAmount,
            prepaidCharged: prepaidCharged,
            totalPaid: prepaidCharged || 0,
            policyApplied: cancellationDetails.policyApplied,
            cancellationReason: cancellationDetails.reason,
            refundProcessed: refundDetails !== null,
            refundDetails: refundDetails,
            cancellationFeeCharged: stripeChargeResult !== null,
            cancellationFeeStatus: this.describeCancellationFee({
                fee: cancellationDetails.cancellationCharge,
                separate: separateCancelChargeAmount,
                isCardPayment,
                charged: stripeChargeResult !== null,
                chargeError: stripeChargeError,
            }).feeStatus,
            separateCancelFeeAmount: separateCancelChargeAmount,
            prepaidRetainedAsFee,
            stripeChargeId: stripeChargeResult?.id || null,
            stripeChargeStatus: stripeChargeResult?.status || null,
            stripeChargeError: stripeChargeError,
            stripeRefundError: stripeRefundError,
            stripeDescriptionError: stripeDescriptionError,
            authHoldReleased: Boolean(
                authHoldRelease &&
                    (authHoldRelease.status === 'canceled' ||
                        authHoldRelease.alreadyCanceled)
            ),
            authHoldReleaseError: authHoldReleaseError,
            // What went back to the card and to the customer's credit.
            refundToCard: split.refundToCard,
            creditReturned: creditBack.returned,
            creditKeptAsFee: creditBack.kept,
            message: creditBack.returned > 0
                ? `${cancellationDetails.message}. ${currencySymbolOf(cancellationDetails.currency)}${creditBack.returned.toFixed(2)} is back in your credit`
                : cancellationDetails.message
        };
    }

    /**
     * Give back what a cancelled booking held: promotions, credit on its invoice, and the credit
     * that paid at booking less the part of a fee the card payment did not cover. Never throws.
     * @returns {{ kept: number, returned: number }} of the booking credit
     */
    async returnBookingCredit(bookingId, split, reason) {
        let out = { kept: 0, returned: 0 };
        const credit = require('../promotions/customerCreditService');
        try {
            out = await credit.settlePrepaidOnCancel({
                bookingId,
                keepAmount: split?.feeFromCredit || 0,
                reason,
            });
        } catch (err) {
            // Nothing moved (rolled back): the release below returns all of it to the customer.
            console.error(`[credit] booking ${bookingId}: keeping the fee from credit failed`, err.message);
        }
        await require('../promotions/bookingPromotionService').releaseForBooking(bookingId, reason);
        return out;
    }

    /**
     * Admin cancel (PATCH /admin/editOrder with Cancelled). No cancellation fee. Gives back
     * everything the order holds: releases an uncaptured card hold, refunds what was captured
     * (card and recorded cash) through the admin refund service, which also claws back the
     * shop's commission and reverses its cash ledger, releases promotions / customer credit and
     * stops a scheduled invoice charge. Safe to call twice: an order already cancelled is left
     * alone and nothing already refunded is refunded again.
     *
     * Money steps run before the status changes; if one fails the order stays as it was
     * (ValidationError, so the admin sees why and can try again).
     */
    async cancelBookingByAdmin(bookingId, { adminUserId = null, reasonText = null, faultBy = null } = {}) {
        const bookingData = await booking.findByPk(bookingId, {
            attributes: [
                'id', 'customerId', 'bookingStatusId', 'zoneId', 'operationalTimeZone',
                'paymentConfirmed', 'paymentIntentId', 'orderTrackId', 'paymentType',
                'laundryShopId', 'adminAssignedShopId', 'driverId', 'deliveryDriverId',
                'pickupCompletedAt',
            ],
        });
        if (!bookingData) throw new NotFoundError('Order not found');
        if (Number(bookingData.bookingStatusId) === 19) {
            return { bookingId: Number(bookingId), status: 'cancelled', alreadyCancelled: true };
        }

        // 1. Uncaptured authorization hold placed at booking → release it.
        let authHoldReleased = false;
        if (
            bookingData.paymentIntentId &&
            !bookingData.paymentConfirmed &&
            (bookingData.paymentType || 'card') !== 'cash'
        ) {
            let intent;
            try {
                intent = await getIntent(bookingData.paymentIntentId);
                if (intent?.status === 'requires_capture') {
                    await cancelPaymentIntent(bookingData.paymentIntentId, {
                        cancellation_reason: 'requested_by_customer',
                        idempotencyKey: `cancel-release-hold-${bookingId}`,
                    });
                    authHoldReleased = true;
                } else if (intent?.status === 'canceled') {
                    authHoldReleased = true;
                }
            } catch (holdErr) {
                throw new ValidationError(
                    `Could not release the card hold, so the order was not cancelled: ${holdErr.message}`
                );
            }
        }

        // Customer credit on the order goes back with it (read before anything is returned).
        const creditHeld = (await require('../promotions/customerCreditService').returnableOnBooking(bookingId)).total;

        // 2. Captured card payments / collected cash → full refund (with shop clawback).
        const adminRefundService = require('../Admin/adminRefundService');
        let refund = null;
        const preview = await adminRefundService.buildRefundPreview(bookingId);
        const unreadable = (preview.charges || []).find((b) => b.status === 'error');
        if (unreadable) {
            throw new ValidationError(
                `Could not check the card payment ${unreadable.paymentIntentId} with Stripe, so the order was not cancelled. Try again.`
            );
        }
        // Also an order only credit paid for: its credit and the shop's share go back the same way.
        if (preview.eligible) {
            const result = await adminRefundService.issueRefund(
                bookingId,
                {
                    mode: 'full',
                    reason: 'Order cancelled by admin',
                    note: reasonText || null,
                    faultBy,
                    idempotencyKey: `admin-cancel-${bookingId}-${Date.now()}`,
                },
                adminUserId
            );
            refund = {
                id: result.refund?.id || null,
                amount: Number(result.refund?.amount || 0),
                currency: result.refund?.currency || preview.currency,
                status: result.refund?.status || null,
            };
            if (result.refund?.status === 'partial_failed') {
                throw new ValidationError(
                    `Part of the refund failed, so the order was not cancelled yet. ` +
                    `${Number(result.remainingRefundable || 0).toFixed(2)} is still to refund; try again.`
                );
            }
        }

        // 3. Commission still credited to the shop with nothing left to refund
        //    (e.g. paid fully by customer credit) → claw it back.
        try {
            const walletService = require('../Agent/agentWalletService');
            const net = await walletService.getNetCommissionForBooking(bookingId);
            if (net > 0.009) {
                const agentUserId = await walletService.resolveShopOwnerUserId(bookingData.laundryShopId);
                if (agentUserId) {
                    await walletService.clawbackCommissionForRefund({
                        bookingId,
                        agentUserId,
                        amount: net,
                        currency: preview.currency || (await bookingCurrencyCode(bookingId)),
                        orderLabel: bookingData.orderTrackId || String(bookingId),
                        refundId: `admin-cancel-${bookingId}`,
                    });
                }
            }
        } catch (clawErr) {
            console.error(`[adminCancel] booking ${bookingId}: commission clawback failed`, clawErr.message);
        }

        // 4. Cancellation record (no fee), status, history.
        await cancelBooking.create({
            bookingId,
            reasonId: null,
            reasonText: String(reasonText || 'Cancelled by admin').slice(0, 255),
            userId: adminUserId || null,
            feeAmount: 0,
            feeCurrency: preview.currency || null,
            ...this.describeCancellationFee({ fee: 0 }),
        });
        await booking.update({ bookingStatusId: 19 }, { where: { id: bookingId } });
        const creditService = require('../promotions/customerCreditService');
        await require('../promotions/bookingPromotionService').releaseForBooking(bookingId, 'Cancelled by admin');
        // Credit already spent for good (the order was paid) comes back too. Idempotent: a full
        // card refund above has already returned it.
        await creditService.restoreSpendForBooking(bookingId, 'Cancelled by admin').catch((err) =>
            console.error(`[adminCancel] booking ${bookingId}: credit not returned`, err?.message || err)
        );
        try {
            await require('../Agent/invoiceAutoChargeService').cancelAutoChargeForBooking(bookingId, 'cancelled by admin');
        } catch (err) {
            console.warn(`[adminCancel] booking ${bookingId}: auto-charge cancel failed`, err?.message || err);
        }
        try {
            const { syncLiveTrackingForBookingStatus } = require('../../utils/liveTrackingRtdb');
            syncLiveTrackingForBookingStatus(bookingId, 19, { reason: 'cancelled' }).catch(() => {});
        } catch (_) { /* ignore */ }

        const at = moment.tz(await resolveBookingOperationalTimeZone(bookingData));
        await bookingHistory.create({
            bookingId,
            bookingStatusId: 19,
            date: at.format('YYYY-MM-DD'),
            time: at.format('HH:mm:ss'),
            actorType: 'admin',
            actorUserId: adminUserId || null,
        });

        // 5. Tell the customer, the shop and the driver(s) that support cancelled it. Not
        //    awaited: a slow push must not hold up the admin's response; never throws.
        this.notifyAdminCancellation(bookingData, {
            refundAmount: refund?.amount || 0,
            refundCurrency: refund?.currency || preview.currency || null,
            holdReleased: authHoldReleased,
            creditReturned: creditHeld,
        }).catch((err) => console.error(`[adminCancel] booking ${bookingId}: notify failed`, err?.message || err));

        return {
            bookingId: Number(bookingId),
            status: 'cancelled',
            cancellationCharge: 0,
            authHoldReleased,
            refund,
            creditReturned: creditHeld,
        };
    }

    /**
     * Admin cancellation messages: the customer is told support cancelled it (never that they
     * did) and what happens to the money; the shop owner and the assigned driver(s) get the
     * socket event the shop app drops orders on, plus a push. Never throws.
     * @param {object} bookingData row loaded before the cancel (status before it)
     */
    async notifyAdminCancellation(bookingData, { refundAmount = 0, refundCurrency = null, holdReleased = false, creditReturned = 0 } = {}) {
        const collected = Boolean(bookingData.pickupCompletedAt) || Number(bookingData.bookingStatusId) >= 7;
        const shopTold = notifyShopOfAdminCancellation(bookingData, {
            findShopOwnerUserId: async (addressId) =>
                (await addressDb.findOne({ where: { id: addressId }, attributes: ['userId'] }))?.userId ?? null,
            sendEvent,
            sendNotification,
        }, { collected });

        let customerTold = Promise.resolve();
        if (bookingData.customerId) {
            let currencySymbol = '';
            try {
                const { warmCurrencySymbols, currencySymbolOf } = require('../../utils/currencySymbols');
                await warmCurrencySymbols();
                currencySymbol = currencySymbolOf(refundCurrency || (await bookingCurrencyCode(bookingData.id))) || '';
            } catch (_) { /* plain number */ }
            const { title, body } = adminCancelCustomerMessage(bookingData, {
                refundAmount,
                holdReleased,
                creditReturned,
                currencySymbol,
            });
            customerTold = sendNotification(bookingData.customerId, title, body, {
                bookingId: String(bookingData.id),
                orderId: String(bookingData.id),
                orderTrackId: String(bookingData.orderTrackId || ''),
                type: 'ORDER_CANCELLED',
                cancelledBy: 'admin',
            }).catch((err) => console.error(`[adminCancel] customer push failed:`, err?.message || err));
        }
        await Promise.all([shopTold, customerTold]);
    }

    /**
     * What happened to a cancellation fee: none, retained (kept from the prepaid amount),
     * charged (card charged now) or owed (could not be collected: declined card, no saved card,
     * or a cash order with no card on file).
     */
    describeCancellationFee({ fee, separate, isCardPayment, charged, chargeError }) {
        const amount = Number(fee) || 0;
        const rest = Number(separate) || 0;
        if (amount <= 0) return { feeStatus: 'none', feeOwed: 0, feeError: null };
        if (rest <= 0) return { feeStatus: 'retained', feeOwed: 0, feeError: null };
        if (isCardPayment && charged) return { feeStatus: 'charged', feeOwed: 0, feeError: null };
        return {
            feeStatus: 'owed',
            feeOwed: parseFloat(rest.toFixed(2)),
            feeError: String(
                chargeError || (isCardPayment ? 'The card could not be charged' : 'Cash order: no card on file to charge')
            ).slice(0, 500),
        };
    }

    /**
     * Resolve cancellation policy for a booking.
     * Prefers the policy snapshotted on the booking, then zone/global active policy,
     * then a built-in free-cancellation fallback for charge calculation.
     * @param {Object} bookingData
     * @returns {Object} Cancellation policy with config (may lack id on fallback)
     */
    async resolveCancellationPolicy(bookingData) {
        // The rules copied when the order was booked win: a later policy edit is for new orders.
        const copied = snapshotPolicy(bookingData, 'cancellation');
        if (copied?.cancellationConfig) return copied;
        if (bookingData.cancellationPolicyId) {
            const snapshotted = await policy.findOne({
                where: { id: bookingData.cancellationPolicyId },
                include: [
                    {
                        model: cancellationPolicyConfig,
                        as: 'cancellationConfig',
                        required: false,
                    },
                ],
            });
            if (snapshotted) return snapshotted;
        }

        const activePolicy = await activePoliciesService.getActiveCancellationPolicy(
            bookingData.zoneId
        );
        if (activePolicy) return activePolicy;

        return {
            cancellationConfig: {
                prePickupFreeChargeWindowMinutes: 120,
                prePickupFirstCancellationLeniency: true,
                prePickupAbsoluteAmount: 0,
                prePickupPercentage: 0,
                unprocessedAbsoluteAmount: 0,
                unprocessedPercentage: 0,
                unprocessedAfterPickupMinutes: 30,
                unprocessedOrderValuePercentage: 0,
                allowCancelUnprocessed: true,
                courtesyWindowDays: 30,
                courtesyCapAmount: 0,
                courtesyCount: 1,
                customerLeniencyEnabled: false,
                // No currency of its own: fees are in the booking zone's currency.
                prePickupAbsoluteCurrency: null,
                unprocessedAbsoluteCurrency: null,
            },
        };
    }

    /**
     * Calculate cancellation charge based on policy and booking status
     * @param {Object} bookingData - Booking data
     * @param {Object} cancellationPolicy - Cancellation policy
     * @param {number} customerId - Customer ID
     * @param {number} [prepaidCharged] - Amount already captured (refund base)
     * @param {number} [feeBaseAmount] - Prepaid bill for % fees: upfront + service fee + tip
     * @returns {Object} Cancellation charge details
     */
    async calculateCancellationCharge(
        bookingData,
        cancellationPolicy,
        customerId,
        prepaidCharged = 0,
        feeBaseAmount = 0
    ) {
        const config = cancellationPolicy.cancellationConfig;
        const bookingStatusId = bookingData.bookingStatusId;
        let cancellationCharge = 0;
        let policyApplied = 'No Charge';
        let reason = '';
        const zoneCurrency = await zoneCurrencyCode(bookingData.zoneId);
        let currency = config.prePickupAbsoluteCurrency || zoneCurrency;

        // Percentage fees use prepaid bill (upfront + service fee + tip), not laundry orderAmount.
        const percentageBase =
            feeBaseAmount > 0
                ? feeBaseAmount
                : this.resolvePrepaidChargedAmount(bookingData);

        // Pre-Pickup Phase (Status 1-3: Order Created, Confirmed, Awaiting Collection)
        const beforeDriverSetOff = [1, 2, 3].includes(Number(bookingStatusId));
        // Not collected and the slot is over: the driver is late or never came, so it is free.
        // (After a failed collection the old slot says nothing: the customer has to pick a new one.)
        const driverLate =
            [1, 2, 3, 4, 5].includes(Number(bookingStatusId)) && !bookingData.pickupRescheduleRequired
                ? (await driverLateness(bookingData, 'pickup')).late
                : false;
        // The driver already came and the customer was not there, or the customer moved the time
        // while the driver was out: that trip is paid for.
        const afterMissedPickup = beforeDriverSetOff && !driverLate
            ? await this.calculateChargeAfterMissedPickup(bookingData, config, customerId, percentageBase)
            : null;
        if (driverLate) {
            policyApplied = 'Free Cancellation — Driver Late';
            reason = 'Our driver did not come in your collection slot, so cancelling is free';
        } else if (afterMissedPickup) {
            cancellationCharge = afterMissedPickup.charge;
            policyApplied = afterMissedPickup.policyApplied;
            reason = afterMissedPickup.reason;
            currency = config.unprocessedAbsoluteCurrency || zoneCurrency;
        } else if (beforeDriverSetOff) {
            const result = await this.calculatePrePickupCharge(
                bookingData,
                config,
                customerId,
                percentageBase
            );
            cancellationCharge = result.charge;
            policyApplied = result.policyApplied;
            reason = result.reason;
            currency = config.prePickupAbsoluteCurrency || zoneCurrency;
        }
        // Unprocessed Phase (Status 4-9: through agent services added; before invoice)
        else if ([4, 5, 6, 7, 8, 9].includes(bookingStatusId)) {
            if (!config.allowCancelUnprocessed) {
                throw new ValidationError("Cancellation is not allowed at this stage according to the policy");
            }

            const result = await this.calculateUnprocessedCharge(
                bookingData,
                config,
                customerId,
                percentageBase
            );
            cancellationCharge = result.charge;
            policyApplied = result.policyApplied;
            reason = result.reason;
            currency = config.unprocessedAbsoluteCurrency || zoneCurrency;
        }
        // Other statuses (12-18: Out for delivery, delivered, on hold, etc.)
        else {
            cancellationCharge = 0;
            policyApplied = 'Free Cancellation';
            reason = 'Booking status allows free cancellation';
        }

        // Customer leniency, only until the driver sets off: from then on the trip and the card
        // payment (Stripe keeps its fee) have been paid for.
        if (beforeDriverSetOff && !afterMissedPickup && config.customerLeniencyEnabled && cancellationCharge > 0) {
            const leniencyResult = await this.applyCustomerLeniency(
                customerId,
                cancellationCharge,
                config
            );
            
            if (leniencyResult.applied) {
                cancellationCharge = leniencyResult.adjustedCharge;
                policyApplied = leniencyResult.policyApplied;
                reason = leniencyResult.reason;
            }
        }

        // Refund = captured prepaid minus cancellation fee (uncaptured hold ⇒ prepaidCharged 0)
        const totalPaid =
            prepaidCharged > 0
                ? prepaidCharged
                : 0;
        const refundAmount = Math.max(0, totalPaid - cancellationCharge);

        return {
            cancellationCharge: parseFloat(cancellationCharge.toFixed(2)),
            refundAmount: parseFloat(refundAmount.toFixed(2)),
            feeBaseAmount: parseFloat((percentageBase || 0).toFixed(2)),
            currency: currency,
            policyApplied: policyApplied,
            reason: reason,
            message: cancellationCharge > 0 
                ? `A cancellation charge of ${currency} ${cancellationCharge.toFixed(2)} will be applied` 
                : 'No cancellation charges applied'
        };
    }

    /**
     * Calculate pre-pickup cancellation charge
     * @param {Object} bookingData - Booking data
     * @param {Object} config - Policy config
     * @param {number} customerId - Customer ID
     * @param {number} [percentageBase] - Prepaid bill (upfront + service fee + tip) for % fees
     * @returns {Object} Charge details
     */
    async calculatePrePickupCharge(
        bookingData,
        config,
        customerId,
        percentageBase = 0
    ) {
        // Collection slots are wall clock in the booking's operational zone: pickup time and "now"
        // are both read there, whatever timezone the phone sends (a phone set to another country
        // must not move the free window).
        const tz = await resolveBookingOperationalTimeZone(bookingData);

        // Both pickup time and now are interpreted in the same timezone so the diff is always accurate.
        const collectionDatePart = this._getStoredDatePart(bookingData.collectionDate, 'collectionDate');
        const collectionDateTime = moment.tz(
            `${collectionDatePart} ${bookingData.collectionTimeFrom}`,
            'YYYY-MM-DD HH:mm:ss',
            tz
        );

        const now = moment.tz(tz);
        const minutesUntilPickup = collectionDateTime.diff(now, 'minutes');

        // A 0-minute free window means no free pre-pickup cancellations.
        const freeWindowMinutes = Number(config.prePickupFreeChargeWindowMinutes) || 0;
        if (freeWindowMinutes > 0 && minutesUntilPickup > freeWindowMinutes) {
            return {
                charge: 0,
                policyApplied: 'Free Cancellation Window',
                reason: `Cancelled ${minutesUntilPickup} minutes before pickup (free window: ${freeWindowMinutes} minutes)`
            };
        }

        // Check first cancellation leniency
        if (config.prePickupFirstCancellationLeniency) {
            const isFirstCancellation = await this.isFirstCancellation(customerId);
            if (isFirstCancellation) {
                return {
                    charge: 0,
                    policyApplied: 'First Cancellation Leniency',
                    reason: 'No charge applied for first cancellation'
                };
            }
        }

        // Calculate charge — % of prepaid bill (upfront + service fee + tip), not laundry orderAmount
        let charge = 0;
        if (config.prePickupAbsoluteAmount) {
            charge = parseFloat(config.prePickupAbsoluteAmount);
        }

        const base = parseFloat(percentageBase) || 0;
        if (config.prePickupPercentage && base > 0) {
            const percentageCharge =
                (base * parseFloat(config.prePickupPercentage)) / 100;
            charge = Math.max(charge, percentageCharge);
        }

        return {
            charge: charge,
            policyApplied: 'Pre-Pickup Cancellation Charge',
            reason: `Cancelled ${minutesUntilPickup} minutes before pickup (outside free window)`
        };
    }

    /**
     * Fee after a collection trip the customer wasted (utils/missedPickupFee.js): the "driver has
     * set off" fee, less the no-show and reschedule fees taken for this order's wasted trips.
     * Null when there was none, or only because of the driver.
     */
    async calculateChargeAfterMissedPickup(bookingData, config, customerId, percentageBase = 0) {
        const [attempts, movedTrips] = await Promise.all([
            bookingAttempt.findAll({
                where: { bookingId: bookingData.id, attemptType: 'pickup', status: 'failed' },
                attributes: ['attemptType', 'status', 'feeAmount', 'feeWaived', 'feeWaiveReason', 'failureChargesFee'],
                raw: true,
            }),
            bookingReschedule.findAll({
                where: { bookingId: bookingData.id, phase: TRIP_PHASES.pickup },
                attributes: ['charge', 'driverLate'],
                raw: true,
            }),
        ]);
        if (!attempts.length && !movedTrips.length) return null;
        const setOff = await this.calculateUnprocessedCharge(bookingData, config, customerId, percentageBase);
        const result = cancelFeeAfterMissedPickups(attempts, setOff.charge, movedTrips);
        if (!result) return null;
        let reason = 'No charge to cancel';
        if (result.charge > 0 && result.moveFees > 0) {
            reason = 'Our driver had already set off when you changed the time. This is the rest of the cancellation fee';
        } else if (result.charge > 0) {
            reason = result.missed
                ? 'Our driver came to collect but could not meet you, so a cancellation fee applies'
                : 'Our driver had already set off when you changed the time, so a cancellation fee applies';
        } else if (result.noShowFees > 0) {
            reason = 'You have already paid the missed collection fee, so cancelling is free';
        } else if (result.moveFees > 0) {
            reason = 'You have already paid for the driver’s trip, so cancelling is free';
        }
        return { charge: result.charge, policyApplied: 'Cancelled After Missed Collection', reason };
    }

    /**
     * Calculate unprocessed cancellation charge
     * @param {Object} bookingData - Booking data
     * @param {Object} config - Policy config
     * @param {number} customerId - Customer ID
     * @param {number} [percentageBase] - Prepaid bill (upfront + service fee + tip) for % fees
     * @returns {Object} Charge details
     */
    async calculateUnprocessedCharge(
        bookingData,
        config,
        customerId,
        percentageBase = 0
    ) {
        let charge = 0;

        // Apply absolute amount
        if (config.unprocessedAbsoluteAmount) {
            charge = parseFloat(config.unprocessedAbsoluteAmount);
        }

        // Single canonical % field: unprocessedOrderValuePercentage (% of prepaid).
        // Legacy fallback: older policies may only have unprocessedPercentage set.
        const configuredPercent =
            config.unprocessedOrderValuePercentage != null &&
            config.unprocessedOrderValuePercentage !== "" &&
            Number(config.unprocessedOrderValuePercentage) > 0
                ? parseFloat(config.unprocessedOrderValuePercentage)
                : parseFloat(config.unprocessedPercentage) || 0;

        const base = parseFloat(percentageBase) || 0;
        if (configuredPercent > 0 && base > 0) {
            const percentageCharge = (base * configuredPercent) / 100;
            charge = Math.max(charge, percentageCharge);
        }

        return {
            charge: charge,
            policyApplied: 'Unprocessed Stage Cancellation',
            reason: [4, 5].includes(Number(bookingData.bookingStatusId))
                ? 'Our driver has already set off to collect your laundry'
                : 'Items have been collected but not yet processed'
        };
    }

    /**
     * Apply customer leniency
     * @param {number} customerId - Customer ID
     * @param {number} currentCharge - Current calculated charge
     * @param {Object} config - Policy config
     * @returns {Object} Leniency result
     */
    async applyCustomerLeniency(customerId, currentCharge, config) {
        const windowStartDate = moment().subtract(config.courtesyWindowDays, 'days').toDate();

        // Count cancellations within the courtesy window
        const recentCancellations = await cancelBooking.count({
            include: [{
                model: booking,
                where: {
                    customerId: customerId,
                    bookingStatusId: 19,
                    createdAt: {
                        [Op.gte]: windowStartDate
                    }
                }
            }]
        });

        // Check if customer is within courtesy count
        if (recentCancellations < config.courtesyCount) {
            const adjustedCharge = Math.min(currentCharge, parseFloat(config.courtesyCapAmount));
            
            return {
                applied: true,
                adjustedCharge: adjustedCharge,
                policyApplied: 'Customer Leniency Applied',
                reason: `Courtesy cancellation ${recentCancellations + 1} of ${config.courtesyCount} (charge capped at ${config.courtesyCapAmount})`
            };
        }

        return {
            applied: false,
            adjustedCharge: currentCharge,
            policyApplied: null,
            reason: null
        };
    }

    /**
     * Check if this is customer's first cancellation
     * @param {number} customerId - Customer ID
     * @returns {boolean} True if first cancellation
     */
    async isFirstCancellation(customerId) {
        const cancellationCount = await cancelBooking.count({
            include: [{
                model: booking,
                where: {
                    customerId: customerId,
                    bookingStatusId: 19
                }
            }]
        });

        return cancellationCount === 0;
    }

    /**
     * Refund prepaid amount via Stripe PaymentIntent + wallet ledger.
     */
    async processRefund(
        customerId,
        bookingId,
        refundAmount,
        currency,
        paymentIntentId,
        orderTrackId,
        stripePresentation = null
    ) {
        const amount = parseFloat(refundAmount) || 0;
        if (amount <= 0) {
            return null;
        }

        const stripeRefund = await refundPaymentIntent(paymentIntentId, amount, {
            reason: "requested_by_customer",
            idempotencyKey: `cancel-refund-${bookingId}-${customerId}`,
            metadata: {
                bookingId: String(bookingId),
                orderTrackId: orderTrackId || String(bookingId),
                type: "cancellation_refund",
            },
            stripeOptions: stripePresentation || undefined,
        });

        if (stripeRefund?.alreadyRefunded) {
            console.log(
                `ℹ️ PaymentIntent ${paymentIntentId} already fully refunded for booking ${bookingId}`
            );
            return {
                stripeRefundId: null,
                stripeRefundStatus: "already_refunded",
                alreadyRefunded: true,
                walletTransactionId: null,
                refundAmount: 0,
                currency: currency,
                paymentIntentId,
                processedAt: moment().format("YYYY-MM-DD HH:mm:ss"),
            };
        }

        const refundedMajor =
            stripeRefund?.amount != null
                ? Number(stripeRefund.amount) / 100
                : amount;

        let walletEntry = null;
        try {
            walletEntry = await wallet.create({
                userId: customerId,
                bookingId: bookingId,
                referenceType: "customer_refund",
                amount: refundedMajor,
                type: "credit",
                description: `Stripe refund for cancelled booking #${
                    orderTrackId || bookingId
                }`,
                currency: currency || (await bookingCurrencyCode(bookingId)),
                status: "completed",
            });
        } catch (walletErr) {
            console.error(
                `⚠️ Wallet ledger failed after Stripe refund for booking ${bookingId}:`,
                walletErr.message
            );
        }

        console.log(
            `✅ Refunded ${refundedMajor} ${currency} for booking ${bookingId} (PI ${paymentIntentId})`
        );

        return {
            stripeRefundId: stripeRefund?.id || null,
            stripeRefundStatus: stripeRefund?.status || null,
            alreadyRefunded: false,
            walletTransactionId: walletEntry?.id || null,
            refundAmount: refundedMajor,
            currency: currency,
            paymentIntentId,
            processedAt: moment().format("YYYY-MM-DD HH:mm:ss"),
        };
    }

    /**
     * Wallet-only credit when there is no PaymentIntent to refund.
     */
    async processWalletRefundOnly(customerId, bookingId, refundAmount, currency) {
        const walletEntry = await wallet.create({
            userId: customerId,
            bookingId: bookingId,
            referenceType: "customer_refund",
            amount: refundAmount,
            type: "credit",
            description: `Refund for cancelled booking #${bookingId}`,
            currency: currency,
            status: "completed",
        });

        return {
            stripeRefundId: null,
            walletTransactionId: walletEntry.id,
            refundAmount: refundAmount,
            currency: currency,
            processedAt: moment().format("YYYY-MM-DD HH:mm:ss"),
        };
    }

    /**
     * Get customer's cancellation history
     * @param {number} customerId - Customer ID
     * @param {number} days - Number of days to look back
     * @returns {Object} Cancellation history
     */
    async getCustomerCancellationHistory(customerId, days = 30) {
        const windowStartDate = moment().subtract(days, 'days').toDate();

        const cancellations = await cancelBooking.findAll({
            include: [{
                model: booking,
                where: {
                    customerId: customerId,
                    bookingStatusId: 19,
                    createdAt: {
                        [Op.gte]: windowStartDate
                    }
                },
                attributes: ['id', 'orderTrackId', 'orderAmount', 'createdAt']
            }],
            order: [['createdAt', 'DESC']]
        });

        return {
            totalCancellations: cancellations.length,
            windowDays: days,
            cancellations: cancellations
        };
    }
}

module.exports = new CancelBookingService();

