'use strict';

/**
 * Recurring series: the tip and the chain of orders.
 *
 * Tip: each auto-created order used to copy the tip of the order before it, with
 * no way to stop it short of cancelling the whole series. The plan now keeps a
 * series tip (recurringPlans.tipAmount) that the customer or an admin can change
 * or remove; new orders use it, and the series' upcoming order that has not been
 * paid or invoiced yet is updated straight away. NULL keeps the old behaviour
 * (copy the previous order's booking-time tip).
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

/**
 * Put [amount] on one order that has not been paid or invoiced yet: its
 * booking-time tip rows, the prepaid tip and totals. Post-delivery extra tips
 * are left alone. Returns null when the order is updated, else why not.
 */
async function applyTipToOpenBooking(bookingRow, amount, transaction) {
    const { tip, billingDetails } = db;
    if (CLOSED_STATUSES.includes(Number(bookingRow.bookingStatusId))) return 'closed';
    if (bookingRow.invoiceStatus === 'finalized') return 'invoiced';
    const billing = await billingDetails.findOne({ where: { bookingId: bookingRow.id }, transaction });
    if (billing && billing.paymentStatus && String(billing.paymentStatus).toLowerCase() !== 'pending') {
        return 'paid';
    }

    const rows = await tip.findAll({ where: { bookingId: bookingRow.id }, transaction });
    const { bookingTips } = splitTips(rows);
    const oldTip = money(bookingTips.reduce((s, r) => s + Number(r.amount || 0), 0));
    if (oldTip === amount) return null;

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

    const delta = money(amount - oldTip);
    if (billing) {
        const isCash = String(bookingRow.paymentType || '').toLowerCase() === 'cash';
        await billing.update(
            {
                total: money(Number(billing.total || 0) + delta),
                prepaidTipAmount: isCash ? 0 : amount,
            },
            { transaction }
        );
    }
    await bookingRow.update({ subTotal: money(Number(bookingRow.subTotal || 0) + delta) }, { transaction });
    return null;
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
 * @returns {{ plan, tipAmount, updatedBookingIds: number[], unchangedBookings: {id, reason}[] }}
 */
async function setRecurringPlanTip({ planId = null, bookingId = null, customerId = null, amount, actor = 'customer' }) {
    const tipAmount = parseTipAmount(amount);
    const plan = await resolvePlan({ planId, bookingId, customerId, actor });
    if (plan.status === 'cancelled') {
        throw new ValidationError('This recurring service is cancelled');
    }

    const { booking } = db;
    const updatedBookingIds = [];
    const unchangedBookings = [];
    const tx = await db.sequelize.transaction();
    try {
        await plan.update(
            { tipAmount, tipUpdatedAt: new Date(), tipUpdatedBy: actor === 'admin' ? 'admin' : 'customer' },
            { transaction: tx }
        );
        // The series' auto-created orders still to come (normally just the next one).
        const upcoming = await booking.findAll({
            where: {
                recurringPlanId: plan.id,
                isRecurringAutoCreated: true,
                bookingStatusId: { [Op.notIn]: CLOSED_STATUSES },
            },
            order: [['id', 'ASC']],
            transaction: tx,
            lock: tx.LOCK.UPDATE,
        });
        for (const row of upcoming) {
            const reason = await applyTipToOpenBooking(row, tipAmount, tx);
            if (reason) unchangedBookings.push({ id: row.id, orderTrackId: row.orderTrackId, reason });
            else updatedBookingIds.push(row.id);
        }
        await tx.commit();
    } catch (err) {
        await tx.rollback().catch(() => {});
        throw err;
    }

    const { serializeRecurringPlan } = require('./recurringBookingService');
    return {
        plan: serializeRecurringPlan(await plan.reload()),
        tipAmount,
        updatedBookingIds,
        unchangedBookings,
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
    parseTipAmount,
    effectiveSeriesTip,
    applyTipToOpenBooking,
    setRecurringPlanTip,
    getRecurringSeries,
    servicesForBookings,
};
