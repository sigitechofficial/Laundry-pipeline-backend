'use strict';

/**
 * Recurring series: the tip and the chain of orders.
 *
 * Tip: each auto-created order used to copy the tip of the order before it, with
 * no way to stop it short of cancelling the whole series. The plan now keeps a
 * series tip (recurringPlans.tipAmount) that the customer or an admin can change
 * or remove; new orders use it, and every order of the series whose bill is
 * still open (the one being looked at and the first order included) is updated
 * straight away. Delivered / closed, invoiced or paid orders keep their bill; a
 * card order already held / charged can get a higher tip (collected at invoice)
 * but not a lower one. NULL keeps the old behaviour (copy the previous order's
 * booking-time tip).
 *
 * Series: every order of a plan, oldest first, with the order that started it
 * (placed date and time, first pickup) for the admin "Started from" view.
 */

const { Op } = require('sequelize');
const db = require('../../models');
const { ValidationError, NotFoundError } = require('../../middlewares/universalErrorHandler');
const { COMPLETED, CANCELLED, REFUNDED } = require('../../constants/bookingStatusIds');
const { bookingTipAmountFromTips, splitTips } = require('../../utils/bookingTips');

const MAX_TIP = 100;
const CLOSED_STATUSES = [COMPLETED, CANCELLED, REFUNDED];

function money(n) {
    const v = Number(n);
    return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

/** '2.50' / 2.5 / '' / null → 2.5 / 0; anything else is refused. */
function parseTipAmount(value) {
    if (value === null || value === undefined || String(value).trim() === '') return 0;
    const n = Number(String(value).trim());
    if (!Number.isFinite(n) || n < 0) throw new ValidationError('Tip must be 0 or more');
    if (n > MAX_TIP) throw new ValidationError(`Tip can be at most ${MAX_TIP}`);
    if (Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) {
        throw new ValidationError('Tip can have at most 2 decimal places');
    }
    return money(n);
}

/** The series tip new orders get: the plan's, else the latest order's booking-time tip. */
async function effectiveSeriesTip(plan, deps = {}) {
    if (plan.tipAmount !== null && plan.tipAmount !== undefined) return money(plan.tipAmount);
    const { booking, tip } = deps.models || db;
    const latest = await booking.findOne({
        where: { [Op.or]: [{ recurringPlanId: plan.id }, { id: plan.sourceBookingId }] },
        order: [['id', 'DESC']],
        attributes: ['id'],
        include: [{ model: tip, as: 'tips', required: false }],
    });
    return latest ? bookingTipAmountFromTips(latest.tips || []) : 0;
}

/** Delivered: the order is back with the customer, its bill is settled at invoice. */
const DELIVERED = 16;
/** Orders whose bill a series-tip change never touches. */
const TIP_CLOSED_STATUSES = [DELIVERED, ...CLOSED_STATUSES];

/**
 * Why a series-tip change cannot go on this order's bill, or null when it can:
 * 'closed' (delivered, completed, cancelled, refunded), 'invoiced', 'paid'.
 */
function tipBlockReason({ bookingStatusId, invoiceStatus, paymentStatus } = {}) {
    if (TIP_CLOSED_STATUSES.includes(Number(bookingStatusId))) return 'closed';
    if (String(invoiceStatus || '').toLowerCase() === 'finalized') return 'invoiced';
    if (paymentStatus && String(paymentStatus).toLowerCase() !== 'pending') return 'paid';
    return null;
}

function isCashOrder(row) {
    return String(row?.paymentType || '').toLowerCase() === 'cash';
}

/**
 * The card was already held (auth hold at booking) or charged (pickup) for this
 * order, so the tip in that hold / charge is what was really prepaid.
 */
function cardAlreadyCharged(row) {
    if (!row || isCashOrder(row)) return false;
    return Boolean(row.paymentIntentId || row.pickupPaymentIntentId || row.paymentConfirmed);
}

/**
 * Money on one open order after its booking-time tip goes from oldTip to amount.
 * - Not yet held / charged (card) or cash: the prepaid basket (billing total,
 *   order subTotal) moves with the tip; a card order's prepaid tip is the new
 *   tip because the pickup charge will take it.
 * - Card already held / charged: total, subTotal and prepaid tip stay what was
 *   really held / charged, so the invoice collects the raise
 *   (amount due = tip − prepaid tip, utils/invoicePaymentSummary.js).
 */
function billingAfterTipChange({ total, subTotal, prepaidTipAmount, oldTip, amount, cash, charged }) {
    const delta = money(amount - oldTip);
    if (charged) {
        return {
            total: money(total),
            subTotal: money(subTotal),
            prepaidTipAmount:
                prepaidTipAmount === null || prepaidTipAmount === undefined || prepaidTipAmount === ''
                    ? money(oldTip)
                    : money(prepaidTipAmount),
        };
    }
    return {
        total: money(Number(total || 0) + delta),
        subTotal: money(Number(subTotal || 0) + delta),
        prepaidTipAmount: cash ? 0 : money(amount),
    };
}

/**
 * Put [amount] on one order whose bill is still open: its booking-time tip
 * rows, the prepaid tip and totals. Post-delivery extra tips are left alone.
 * Returns null when the order carries [amount] afterwards, else why not:
 * 'closed' | 'invoiced' | 'paid' | 'lowering_after_charge'.
 */
async function applyTipToOpenBooking(bookingRow, amount, transaction) {
    const { tip, billingDetails } = db;
    const billing = await billingDetails.findOne({ where: { bookingId: bookingRow.id }, transaction });
    const blocked = tipBlockReason({
        bookingStatusId: bookingRow.bookingStatusId,
        invoiceStatus: bookingRow.invoiceStatus,
        paymentStatus: billing?.paymentStatus,
    });
    if (blocked) return blocked;

    const rows = await tip.findAll({ where: { bookingId: bookingRow.id }, transaction });
    const { bookingTips } = splitTips(rows);
    const oldTip = money(bookingTips.reduce((s, r) => s + Number(r.amount || 0), 0));
    if (oldTip === amount) return null;

    const charged = cardAlreadyCharged(bookingRow);
    // The card already paid / holds this order's tip: it can go up (the
    // invoice collects the difference) but not down on this order.
    if (charged && amount < oldTip) return 'lowering_after_charge';

    if (amount > 0) {
        if (bookingTips.length) {
            await bookingTips[0].update({ amount }, { transaction });
            for (const extra of bookingTips.slice(1)) await extra.destroy({ transaction });
        } else {
            await tip.create({ bookingId: bookingRow.id, amount, source: 'booking' }, { transaction });
        }
    } else {
        for (const row of bookingTips) await row.destroy({ transaction });
    }

    const next = billingAfterTipChange({
        total: billing?.total,
        subTotal: bookingRow.subTotal,
        prepaidTipAmount: billing?.prepaidTipAmount,
        oldTip,
        amount,
        cash: isCashOrder(bookingRow),
        charged,
    });
    if (billing) {
        await billing.update({ total: next.total, prepaidTipAmount: next.prepaidTipAmount }, { transaction });
    }
    if (next.subTotal !== money(bookingRow.subTotal)) {
        await bookingRow.update({ subTotal: next.subTotal }, { transaction });
    }
    return null;
}

/** Credit pays its part of an uncharged card order's new total (never throws). */
async function resplitCredit(bookingId) {
    try {
        const { booking, billingDetails } = db;
        const row = await booking.findByPk(bookingId, {
            attributes: ['id', 'customerId', 'zoneId', 'paymentType', 'paymentIntentId', 'pickupPaymentIntentId', 'paymentConfirmed'],
            include: [{ model: billingDetails, as: 'billingDetail', attributes: ['total'], required: false }],
        });
        if (!row || isCashOrder(row) || cardAlreadyCharged(row)) return;
        await require('../promotions/bookingPromotionService').applyCreditAtBooking({
            bookingId: row.id,
            customerId: row.customerId,
            zoneId: row.zoneId,
            paymentType: row.paymentType,
            prepaidTotal: row.billingDetail?.total,
        });
    } catch (err) {
        console.warn(`[recurringTip] booking ${bookingId}: credit split failed`, err?.message || err);
    }
}

const REASON_TEXT = {
    closed: 'is already delivered or closed',
    invoiced: 'is already invoiced',
    paid: 'is already paid',
};

/**
 * One sentence for the customer / admin: what happened to the order they are
 * looking at (when known) and to the rest of the series.
 */
function buildTipMessage({ tipAmount, results = [], currentBookingId = null, currentStatusId = null }) {
    const amount = money(tipAmount);
    const amountText = amount.toFixed(2);
    const current = currentBookingId != null
        ? results.find((r) => Number(r.id) === Number(currentBookingId))
        : null;
    const others = results.filter((r) => !current || Number(r.id) !== Number(current.id));
    const otherUpdated = others.filter((r) => r.status === 'updated');
    const otherSkipped = others.filter((r) => r.status === 'skipped');
    const parts = [];

    if (current && current.status === 'updated') {
        parts.push(
            amount > 0
                ? `Tip is now ${amountText} on this order and every next order.`
                : 'Tip removed from this order and every next order.'
        );
    } else if (current && current.reason === 'lowering_after_charge') {
        parts.push(
            `This order was already charged with its tip, so it keeps it. ${
                amount > 0 ? `The new tip of ${amountText}` : 'No tip'
            } applies from the next order.`
        );
    } else if (current) {
        const st = Number(currentStatusId ?? current.bookingStatusId);
        const delivered = st === DELIVERED || st === COMPLETED;
        const terminal = st === CANCELLED || st === REFUNDED;
        parts.push(
            `${amount > 0 ? `Tip of ${amountText}` : 'No tip'} applies from the next order. This order ${
                REASON_TEXT[current.reason] || 'cannot change'
            }, so its bill does not change.`
        );
        if (amount > 0 && !terminal) {
            parts.push(
                delivered
                    ? 'To tip this order, use "Add extra tip".'
                    : 'To tip this order, use "Add extra tip" after delivery.'
            );
        }
    } else {
        parts.push(
            amount > 0
                ? `Tip for this recurring service is now ${amountText}.`
                : 'Tip removed from this recurring service.'
        );
    }

    if (otherUpdated.length) {
        parts.push(`Also updated: ${otherUpdated.map((r) => `#${r.orderTrackId || r.id}`).join(', ')}.`);
    }
    for (const r of otherSkipped) {
        const why = r.reason === 'lowering_after_charge'
            ? 'was already charged, so it keeps its tip'
            : `${REASON_TEXT[r.reason] || 'cannot change'}, so it is not changed`;
        parts.push(`Order #${r.orderTrackId || r.id} ${why}.`);
    }
    return parts.join(' ');
}

/** What a tip change does to this order: 'this_and_next' or 'next' (with why). */
async function tipScopeForBooking(bookingId) {
    const { booking, billingDetails } = db;
    const row = await booking.findByPk(bookingId, {
        attributes: ['id', 'bookingStatusId', 'invoiceStatus', 'paymentType', 'paymentIntentId',
            'pickupPaymentIntentId', 'paymentConfirmed'],
    });
    if (!row) return { appliesTo: 'next', canChangeTipForThisOrder: false, reason: 'not_found' };
    const billing = await billingDetails.findOne({ where: { bookingId: row.id }, attributes: ['paymentStatus'] });
    const reason = tipBlockReason({
        bookingStatusId: row.bookingStatusId,
        invoiceStatus: row.invoiceStatus,
        paymentStatus: billing?.paymentStatus,
    });
    return {
        appliesTo: reason ? 'next' : 'this_and_next',
        canChangeTipForThisOrder: !reason,
        // Once the card holds / paid this order's tip it can only go up here.
        canLowerTipForThisOrder: !reason && !cardAlreadyCharged(row),
        reason,
    };
}

async function resolvePlan({ planId, bookingId, customerId, actor }) {
    const { recurringPlan } = db;
    let plan = null;
    if (planId) {
        plan = await recurringPlan.findByPk(Number(planId));
    } else if (bookingId) {
        const { findPlanForBooking } = require('./recurringBookingService');
        const found = await findPlanForBooking(bookingId, {
            customerId: actor === 'customer' ? customerId : null,
        });
        plan = found.plan;
    } else {
        throw new ValidationError('planId or bookingId is required');
    }
    if (!plan) throw new NotFoundError('Recurring plan not found');
    if (actor === 'customer' && Number(plan.customerId) !== Number(customerId)) {
        throw new NotFoundError('Recurring plan not found');
    }
    if (actor === 'admin' && customerId != null && Number(plan.customerId) !== Number(customerId)) {
        throw new NotFoundError('Recurring plan not found');
    }
    return plan;
}

/**
 * Change or remove (amount 0) the tip of a recurring series.
 *
 * The series tip is saved on the plan (new orders get it). Every order of the
 * series whose bill is still open gets it too, the order that started the
 * series included: not delivered / closed, not invoiced, not paid. An order
 * whose card was already held / charged keeps its tip when the new one is
 * lower. [bookingId] is the order the customer / admin is looking at; its
 * result is always reported, even when it is closed.
 *
 * @returns {{ plan, tipAmount, results: {id, orderTrackId, bookingStatusId, status, reason}[],
 *   updatedBookingIds: number[], unchangedBookings: {id, orderTrackId, reason}[], message: string }}
 */
async function setRecurringPlanTip({ planId = null, bookingId = null, customerId = null, amount, actor = 'customer' }) {
    const tipAmount = parseTipAmount(amount);
    const plan = await resolvePlan({ planId, bookingId, customerId, actor });
    if (plan.status === 'cancelled') {
        throw new ValidationError('This recurring service is cancelled');
    }

    const { booking } = db;
    const results = [];
    const currentId = bookingId != null && Number.isFinite(Number(bookingId)) ? Number(bookingId) : null;
    const tx = await db.sequelize.transaction();
    try {
        await plan.update(
            { tipAmount, tipUpdatedAt: new Date(), tipUpdatedBy: actor === 'admin' ? 'admin' : 'customer' },
            { transaction: tx }
        );
        // Every order of the series still open (the first order included).
        const seriesWhere = [{ recurringPlanId: plan.id }];
        if (plan.sourceBookingId) seriesWhere.push({ id: plan.sourceBookingId });
        const open = await booking.findAll({
            where: {
                [Op.or]: seriesWhere,
                bookingStatusId: { [Op.notIn]: TIP_CLOSED_STATUSES },
            },
            order: [['id', 'ASC']],
            transaction: tx,
            lock: tx.LOCK.UPDATE,
        });
        for (const row of open) {
            const reason = await applyTipToOpenBooking(row, tipAmount, tx);
            results.push({
                id: row.id,
                orderTrackId: row.orderTrackId || null,
                bookingStatusId: row.bookingStatusId,
                status: reason ? 'skipped' : 'updated',
                reason: reason || null,
            });
        }
        // The order being looked at is closed: say so (its bill is not changed).
        if (currentId != null && !results.some((r) => Number(r.id) === currentId)) {
            const cur = await booking.findByPk(currentId, {
                attributes: ['id', 'orderTrackId', 'bookingStatusId'],
                transaction: tx,
            });
            if (cur) {
                results.push({
                    id: cur.id,
                    orderTrackId: cur.orderTrackId || null,
                    bookingStatusId: cur.bookingStatusId,
                    status: 'skipped',
                    reason: 'closed',
                });
            }
        }
        await tx.commit();
    } catch (err) {
        await tx.rollback().catch(() => {});
        throw err;
    }

    // Orders whose card is not held yet: the new total is split between credit and card again.
    for (const r of results.filter((x) => x.status === 'updated')) {
        await resplitCredit(r.id);
    }

    const { serializeRecurringPlan } = require('./recurringBookingService');
    return {
        plan: serializeRecurringPlan(await plan.reload()),
        tipAmount,
        results,
        updatedBookingIds: results.filter((r) => r.status === 'updated').map((r) => r.id),
        unchangedBookings: results
            .filter((r) => r.status === 'skipped')
            .map((r) => ({ id: r.id, orderTrackId: r.orderTrackId, reason: r.reason })),
        message: buildTipMessage({ tipAmount, results, currentBookingId: currentId }),
    };
}

function seriesRow(b, rootId, currentId, servicesByBooking = new Map()) {
    return {
        id: b.id,
        orderTrackId: b.orderTrackId || null,
        placedAt: b.createdAt || null,
        collectionDate: b.collectionDate || null,
        collectionTimeFrom: b.collectionTimeFrom || null,
        collectionTimeTo: b.collectionTimeTo || null,
        bookingStatusId: b.bookingStatusId,
        bookingStatusName: b.bookingStatus?.title || null,
        deliveryDate: b.deliveryDate || null,
        deliveryTimeFrom: b.deliveryTimeFrom || null,
        deliveryTimeTo: b.deliveryTimeTo || null,
        services: servicesByBooking.get(Number(b.id)) || [],
        isRecurringAutoCreated: Boolean(b.isRecurringAutoCreated),
        isStart: Number(b.id) === Number(rootId),
        isCurrent: currentId != null && Number(b.id) === Number(currentId),
    };
}

/** bookingId → its services [{ id, name }] (distinct, in the order picked). */
async function servicesForBookings(bookingIds) {
    const map = new Map();
    if (!bookingIds.length) return map;
    const { customerSelectedService, service } = db;
    const rows = await customerSelectedService.findAll({
        where: { bookingId: { [Op.in]: bookingIds } },
        attributes: ['id', 'bookingId', 'serviceId'],
        include: [{ model: service, attributes: ['id', 'name'], required: false, paranoid: false }],
        order: [['id', 'ASC']],
    });
    for (const r of rows) {
        const id = Number(r.bookingId);
        const list = map.get(id) || [];
        const sid = Number(r.serviceId);
        if (!list.some((x) => x.id === sid)) {
            list.push({ id: sid, name: r.service?.name || `Service #${sid}` });
        }
        map.set(id, list);
    }
    return map;
}

/**
 * The whole series an order belongs to, oldest first, and the order that started it.
 * Returns null when the order is not on a recurring plan.
 */
async function getRecurringSeries({ bookingId = null, planId = null, customerId = null }) {
    const { booking, recurringPlan, bookingStatus } = db;
    let plan = null;
    if (planId) {
        plan = await recurringPlan.findByPk(Number(planId));
    } else {
        const { findPlanForBooking } = require('./recurringBookingService');
        plan = (await findPlanForBooking(bookingId, { customerId })).plan;
    }
    if (!plan) return null;
    if (customerId != null && Number(plan.customerId) !== Number(customerId)) return null;

    const rows = await booking.findAll({
        where: { [Op.or]: [{ recurringPlanId: plan.id }, { id: plan.sourceBookingId }] },
        attributes: [
            'id', 'orderTrackId', 'createdAt', 'collectionDate', 'collectionTimeFrom',
            'collectionTimeTo', 'bookingStatusId', 'isRecurringAutoCreated',
            'deliveryDate', 'deliveryTimeFrom', 'deliveryTimeTo',
        ],
        include: [{ model: bookingStatus, attributes: ['id', 'title'], required: false }],
        order: [['id', 'ASC']],
    });

    const rootId = plan.sourceBookingId || rows[0]?.id || null;
    const servicesByBooking = await servicesForBookings(rows.map((b) => b.id));
    const orders = rows.map((b) => seriesRow(b, rootId, bookingId, servicesByBooking));
    const customer = await db.users.findByPk(plan.customerId, {
        attributes: ['id', 'firstName', 'lastName'],
    });
    const { serializeRecurringPlan } = require('./recurringBookingService');
    return {
        plan: serializeRecurringPlan(plan),
        tipAmount: await effectiveSeriesTip(plan),
        // What a tip change does to the order being looked at.
        thisOrder: bookingId ? await tipScopeForBooking(bookingId) : null,
        tipSetBy: plan.tipUpdatedBy || null,
        tipUpdatedAt: plan.tipUpdatedAt || null,
        startedFrom: orders.find((o) => o.isStart) || null,
        // What the series picks up each time (the latest order's services).
        services: orders.length ? orders[orders.length - 1].services : [],
        customer: customer
            ? { id: customer.id, name: [customer.firstName, customer.lastName].filter(Boolean).join(' ') }
            : null,
        orderCount: orders.length,
        orders,
    };
}

module.exports = {
    MAX_TIP,
    TIP_CLOSED_STATUSES,
    parseTipAmount,
    effectiveSeriesTip,
    tipBlockReason,
    cardAlreadyCharged,
    billingAfterTipChange,
    buildTipMessage,
    tipScopeForBooking,
    applyTipToOpenBooking,
    setRecurringPlanTip,
    getRecurringSeries,
    servicesForBookings,
};
