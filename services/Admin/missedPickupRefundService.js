'use strict';

/**
 * Missed pickup refunds (admin catch-up).
 *
 * Before services/Agent/noShowEnforcementService.settlePickupAttemptsExhausted existed, an
 * order cancelled after its last missed pickup kept everything the customer had paid at
 * "On the way" (and a card hold was never released). This lists those orders and lets an
 * admin settle them one at a time:
 *   refund = paid − the no-show fee of the last attempt (never negative), or the hold released.
 *
 * Every settlement, automatic (driver's last failed pickup) or by an admin, is written to
 * missed_pickup_settlements: who, when, amounts and the full result. That row is also the
 * "already settled" marker and the lock that stops two admins settling the same order at once.
 *
 * Detection (all of):
 *   - status Cancelled (19), paid by card with a PaymentIntent (captured or a hold);
 *   - pickupAttemptCount >= maxPickupAttempts (default 3) and a failed pickup attempt exists;
 *   - not cancelled by the customer or an admin (no cancelBookings row);
 *   - nothing refunded yet (no customer_refund wallet row, no admin refund) and no succeeded
 *     settlement row.
 *
 * The fee is never taken twice. For each order the list says how the fee stands:
 *   kept      already kept from the payment (rerun)            → refund paid − kept;
 *   separate  charged / owed on its own (ledger row)             → refund everything paid;
 *   unknown   the fee was charged before the fee ledger existed, so it is not known whether the
 *             card was charged on its own. At settle time Stripe is asked (the customer's
 *             payments, same helper as the admin refund preview): a successful no-show charge
 *             for this order → refund everything paid; none → keep the fee from the payment.
 *             If Stripe cannot be read, nothing is done (the admin can try again);
 *   none      no fee (waived / zero)                           → refund everything paid.
 * The catch-up never charges the customer's card for a fee now.
 */

const { Op, QueryTypes } = require('sequelize');
const db = require('../../models');
const { ValidationError, NotFoundError, ConflictError } = require('../../middlewares/universalErrorHandler');
const { clampListLimit, clampPage } = require('../../utils/listLimit');
const { describeSettlement, findSeparateNoShowCharge, round } = require('../../utils/missedPickupRefund');

const CANCELLED = 19;
const DEFAULT_MAX_PICKUP_ATTEMPTS = 3;
/** A "processing" row older than this is treated as a crashed run and may be claimed again. */
const STALE_PROCESSING_MS = 10 * 60 * 1000;

function isMissingTable(err) {
    const code = err?.original?.code || err?.parent?.code || err?.code;
    return code === 'ER_NO_SUCH_TABLE' || /doesn't exist|no such table/i.test(String(err?.message || ''));
}

function notInstalledError() {
    return new ValidationError(
        'Missed pickup refunds are not set up on this server yet (run the database migration).',
        { code: 'NOT_INSTALLED' }
    );
}

/** SQL: ids of the bookings to list (optionally one booking / one zone). */
async function candidateIds({ zoneId = null, bookingId = null, search = null, limit = null, offset = 0, count = false } = {}) {
    const t = (model) => {
        const name = model.getTableName();
        return `\`${typeof name === 'string' ? name : name.tableName}\``;
    };
    const where = [
        'b.bookingStatusId = :cancelled',
        'b.deletedAt IS NULL',
        "COALESCE(b.paymentType, 'card') <> 'cash'",
        'b.paymentIntentId IS NOT NULL',
        `COALESCE(b.pickupAttemptCount, 0) >= COALESCE(NULLIF(b.maxPickupAttempts, 0), ${DEFAULT_MAX_PICKUP_ATTEMPTS})`,
        `EXISTS (SELECT 1 FROM ${t(db.bookingAttempt)} a WHERE a.bookingId = b.id AND a.attemptType = 'pickup' AND a.status = 'failed')`,
        `NOT EXISTS (SELECT 1 FROM ${t(db.cancelBooking)} c WHERE c.bookingId = b.id)`,
        `NOT EXISTS (SELECT 1 FROM ${t(db.wallet)} w WHERE w.bookingId = b.id AND w.referenceType = 'customer_refund' AND w.deletedAt IS NULL)`,
        `NOT EXISTS (SELECT 1 FROM ${t(db.bookingRefund)} r WHERE r.bookingId = b.id AND r.deletedAt IS NULL)`,
        `NOT EXISTS (SELECT 1 FROM ${t(db.missedPickupSettlement)} s WHERE s.bookingId = b.id AND s.status = 'succeeded')`,
    ];
    const replacements = { cancelled: CANCELLED };
    if (zoneId) {
        where.push('b.zoneId = :zoneId');
        replacements.zoneId = Number(zoneId);
    }
    if (bookingId) {
        where.push('b.id = :bookingId');
        replacements.bookingId = Number(bookingId);
    }
    if (search) {
        where.push('(CAST(b.id AS CHAR) = :search OR b.orderTrackId LIKE :searchLike)');
        replacements.search = String(search);
        replacements.searchLike = `%${String(search)}%`;
    }
    const base = `FROM ${t(db.booking)} b WHERE ${where.join(' AND ')}`;
    if (count) {
        const [row] = await db.sequelize.query(`SELECT COUNT(*) AS n ${base}`, { replacements, type: QueryTypes.SELECT });
        return Number(row?.n || 0);
    }
    let sql = `SELECT b.id ${base} ORDER BY b.updatedAt DESC, b.id DESC`;
    if (limit) {
        sql += ' LIMIT :limit OFFSET :offset';
        replacements.limit = Number(limit);
        replacements.offset = Number(offset) || 0;
    }
    const rows = await db.sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
    return rows.map((r) => Number(r.id));
}

async function loadBookings(ids) {
    if (!ids.length) return [];
    return db.booking.findAll({
        where: { id: ids },
        attributes: [
            'id', 'orderTrackId', 'customerId', 'zoneId', 'bookingStatusId', 'orderAmount',
            'paymentType', 'paymentConfirmed', 'paymentIntentId', 'pickupAttemptCount',
            'maxPickupAttempts', 'updatedAt',
        ],
        include: [
            { model: db.billingDetails, as: 'billingDetail', required: false, attributes: ['upfrontAmount', 'serviceCharge', 'total', 'creditAtBooking'] },
            { model: db.tip, as: 'tips', required: false, attributes: ['id', 'amount'] },
            { model: db.users, as: 'customer', required: false, attributes: ['id', 'firstName', 'lastName', 'email', 'stripeCustomerId'] },
            { model: db.zone, required: false, attributes: ['id', 'name'] },
        ],
    });
}

/** Last failed pickup attempt + the fee ledger rows of it, per booking. */
async function loadFeeFacts(ids) {
    const facts = new Map();
    if (!ids.length) return facts;
    const attempts = await db.bookingAttempt.findAll({
        where: { bookingId: ids, attemptType: 'pickup', status: 'failed' },
        attributes: ['id', 'bookingId', 'feeAmount', 'feeCurrency', 'feeWaived', 'failedAt', 'attemptNumber'],
        order: [['id', 'DESC']],
        raw: true,
    });
    const last = new Map();
    for (const a of attempts) if (!last.has(Number(a.bookingId))) last.set(Number(a.bookingId), a);
    const refs = [];
    for (const a of last.values()) refs.push(Number(a.id), -Number(a.id));
    let ledger = [];
    if (refs.length) {
        ledger = await db.customerOutstandingFee
            .findAll({ where: { feeType: 'no_show', sourceRefId: refs }, attributes: ['sourceRefId', 'amount', 'status'], raw: true })
            .catch(() => []);
    }
    for (const [bookingId, a] of last) {
        const kept = ledger.find((r) => Number(r.sourceRefId) === -Number(a.id));
        const separate = ledger.find((r) => Number(r.sourceRefId) === Number(a.id));
        facts.set(bookingId, {
            attempt: a,
            fee: a.feeWaived ? 0 : round(a.feeAmount),
            keptAmount: kept ? round(kept.amount) : null,
            separateRecorded: Boolean(separate),
            separateStatus: separate?.status || null,
        });
    }
    return facts;
}

async function cancelledAtMap(ids) {
    const map = new Map();
    if (!ids.length) return map;
    const rows = await db.bookingHistory.findAll({
        where: { bookingId: ids, bookingStatusId: CANCELLED },
        attributes: ['bookingId', 'createdAt'],
        order: [['id', 'ASC']],
        raw: true,
    });
    for (const r of rows) map.set(Number(r.bookingId), r.createdAt);
    return map;
}

async function buildRows(bookings) {
    const ids = bookings.map((b) => Number(b.id));
    const { zoneCurrencyCode } = require('../../utils/zoneCurrency');
    const { warmCurrencySymbols, currencySymbolOf } = require('../../utils/currencySymbols');
    await warmCurrencySymbols().catch(() => {});
    const cancelBookingService = require('../Customer/cancelBookingService');
    const [facts, cancelledAt, settlements] = await Promise.all([
        loadFeeFacts(ids),
        cancelledAtMap(ids),
        db.missedPickupSettlement.findAll({ where: { bookingId: ids }, raw: true }),
    ]);
    const settlementBy = new Map(settlements.map((s) => [Number(s.bookingId), s]));
    const out = [];
    for (const b of bookings) {
        const f = facts.get(Number(b.id)) || { fee: 0, keptAmount: null, separateRecorded: false, attempt: null };
        const currency = await zoneCurrencyCode(b.zoneId);
        const feeCurrency = f.attempt?.feeCurrency || currency;
        // The card part only: credit that paid at booking goes back to credit, not to the card.
        const prepaid = cancelBookingService.splitCancelMoney({ booking: b }).card;
        const d = describeSettlement({
            paymentConfirmed: Boolean(b.paymentConfirmed),
            prepaid,
            fee: f.fee,
            feeCurrency,
            bookingCurrency: currency,
            keptAmount: f.keptAmount,
            separateRecorded: f.separateRecorded,
        });
        const s = settlementBy.get(Number(b.id)) || null;
        const name = [b.customer?.firstName, b.customer?.lastName].filter(Boolean).join(' ').trim();
        out.push({
            bookingId: Number(b.id),
            orderTrackId: b.orderTrackId || null,
            customer: { id: b.customerId, name: name || null },
            zone: b.zone ? { id: b.zone.id, name: b.zone.name } : { id: b.zoneId, name: null },
            cancelledAt: cancelledAt.get(Number(b.id)) || b.updatedAt,
            pickupAttempts: Number(b.pickupAttemptCount) || 0,
            attemptId: f.attempt ? Number(f.attempt.id) : null,
            currency,
            currencySymbol: currencySymbolOf(currency) || '',
            feeCurrency,
            ...d,
            lastAttempt: s
                ? { status: s.status, error: s.error || null, at: s.updatedAt, source: s.source }
                : null,
        });
    }
    return out;
}

/**
 * GET /admin/missedPickupRefunds
 * @returns {{ rows, pagination, totals, notInstalled? }}
 */
async function list({ zoneId = null, search = null, page, limit } = {}) {
    const p = clampPage(page);
    const l = clampListLimit(limit, 25, 200);
    try {
        const [total, ids] = await Promise.all([
            candidateIds({ zoneId, search, count: true }),
            candidateIds({ zoneId, search, limit: l, offset: (p - 1) * l }),
        ]);
        const bookings = await loadBookings(ids);
        const order = new Map(ids.map((id, i) => [id, i]));
        bookings.sort((a, b) => order.get(Number(a.id)) - order.get(Number(b.id)));
        const rows = await buildRows(bookings);
        return { rows, pagination: { page: p, limit: l, total } };
    } catch (err) {
        if (isMissingTable(err)) {
            return { rows: [], pagination: { page: p, limit: l, total: 0 }, notInstalled: true };
        }
        throw err;
    }
}

/**
 * Take the settlement lock for a booking: a new "processing" row, or a failed / stale one
 * claimed again. Returns { row, existing } — existing is a succeeded row (nothing to do).
 */
async function claim(bookingId, { source, actorType, actorUserId, attemptId }) {
    const fields = { status: 'processing', source, actorType, actorUserId: actorUserId || null, attemptId: attemptId || null, error: null };
    try {
        const row = await db.missedPickupSettlement.create({ bookingId, ...fields });
        return { row };
    } catch (err) {
        if (err?.name !== 'SequelizeUniqueConstraintError') throw err;
    }
    const existing = await db.missedPickupSettlement.findOne({ where: { bookingId } });
    if (!existing) throw new ConflictError('This order is being settled right now. Refresh in a moment.');
    if (existing.status === 'succeeded') return { existing };
    const staleBefore = new Date(Date.now() - STALE_PROCESSING_MS);
    const [n] = await db.missedPickupSettlement.update(fields, {
        where: {
            id: existing.id,
            [Op.or]: [{ status: 'failed' }, { status: 'processing', updatedAt: { [Op.lt]: staleBefore } }],
        },
    });
    if (n !== 1) throw new ConflictError('This order is being settled right now. Refresh in a moment.');
    return { row: await db.missedPickupSettlement.findByPk(existing.id) };
}

function settlementFields(result, { paid }) {
    return {
        currency: result?.currency || null,
        paidAmount: round(paid),
        feeAmount: round(result?.feeAmount),
        feeRetained: round(result?.feeRetainedFromPrepaid),
        refundAmount: round(result?.refundAmount),
        holdReleased: Boolean(result?.holdReleased),
        feeTakenSeparately: Boolean(result?.feeTakenSeparately),
        result: result ? JSON.parse(JSON.stringify({ ...result, feeCharge: result.feeCharge || null })) : null,
        error: result?.errors?.length ? result.errors.join('; ').slice(0, 1000) : null,
        status: result?.errors?.length ? 'failed' : 'succeeded',
    };
}

/**
 * Record the automatic settlement (driver's last failed pickup). Never throws: the
 * cancellation has happened; a missing table only means the audit is not installed yet.
 */
async function recordAutoSettlement({ bookingId, attemptId = null, actorUserId = null, settlement }) {
    try {
        const fields = settlementFields(settlement, { paid: settlement?.prepaid });
        const [row, created] = await db.missedPickupSettlement.findOrCreate({
            where: { bookingId },
            defaults: { bookingId, attemptId, source: 'auto', actorType: 'agent', actorUserId: actorUserId || null, ...fields },
        });
        if (!created && row.status !== 'succeeded') await row.update({ attemptId, ...fields });
        return row;
    } catch (err) {
        console.warn(`[missedPickupRefund] audit row for booking ${bookingId} not written:`, err?.message || err);
        return null;
    }
}

/**
 * Was this booking's no-show fee charged to the card on its own (before the fee ledger)?
 * Asks Stripe for the customer's payments; the booking's own payment must be among them,
 * otherwise the answer cannot be trusted and nothing is done.
 */
async function feeChargedSeparatelyInStripe(b, attemptId) {
    const stripeCustomerId = b.customer?.stripeCustomerId;
    if (!stripeCustomerId) return { charged: false, checked: true, reason: 'no Stripe customer: no separate charge possible' };
    const { listPaymentIntentsForCustomer } = require('../../controllers/stripe');
    const intents = await listPaymentIntentsForCustomer(stripeCustomerId);
    const sawOwnPayment = (intents || []).some((pi) => pi?.id === b.paymentIntentId);
    if (!sawOwnPayment) {
        throw new ValidationError(
            'Could not check Stripe for an earlier no-show charge on this order, so nothing was refunded. Try again in a moment.',
            { code: 'STRIPE_CHECK_FAILED' }
        );
    }
    const hit = findSeparateNoShowCharge(intents, { bookingId: b.id, attemptId });
    return { charged: Boolean(hit), checked: true, paymentIntentId: hit?.id || null };
}

async function notifyCustomer(b, result) {
    try {
        const { sendNotification } = require('../../utils/notification');
        const { warmCurrencySymbols, currencySymbolOf } = require('../../utils/currencySymbols');
        await warmCurrencySymbols().catch(() => {});
        const sym = currencySymbolOf(result.currency) || '';
        const label = b.orderTrackId || String(b.id);
        const refund = round(result.refundAmount);
        let body;
        if (refund > 0) {
            body = `${sym}${refund.toFixed(2)} has been refunded to your card for order #${label}, which was cancelled after missed pickups` +
                (result.feeRetainedFromPrepaid > 0 ? ` (${sym}${round(result.prepaid).toFixed(2)} paid minus the ${sym}${round(result.feeRetainedFromPrepaid).toFixed(2)} missed-collection fee)` : '') +
                '. It can take a few working days to appear on your statement.';
        } else if (result.holdReleased) {
            body = `The hold on your card for order #${label} has been released.`;
        } else {
            return;
        }
        sendNotification(b.customerId, 'Refund issued', body, {
            bookingId: String(b.id),
            orderId: String(b.id),
            orderTrackId: String(b.orderTrackId || ''),
            type: 'ORDER_REFUNDED',
            amount: refund.toFixed(2),
        }).catch((err) => console.error('[missedPickupRefund] push failed:', err?.message || err));
        if (b.customer?.email) {
            const { sendEmailViaAPI } = require('../../helper/zeptomailApi');
            const text = `Hi ${b.customer.firstName || 'Customer'},\n\n${body}\n\n- Just Dry Cleaners`;
            sendEmailViaAPI({
                to: b.customer.email,
                subject: refund > 0 ? `Refund for order #${label}` : `Card hold released for order #${label}`,
                text,
                html: `<div style="font-family:Arial,sans-serif;line-height:1.6"><p>${text.replace(/\n/g, '<br/>')}</p></div>`,
            }).catch((err) => console.error('[missedPickupRefund] email failed:', err?.message || err));
        }
    } catch (err) {
        console.error('[missedPickupRefund] notify failed:', err?.message || err);
    }
}

/**
 * POST /admin/missedPickupRefunds/:bookingId/settle — one order, idempotent.
 * @param {object} p
 * @param {number} p.bookingId
 * @param {number|null} p.adminUserId who did it (audit)
 * @param {number|null} p.scopedZoneId zone staff: only orders of their zone
 * @param {object} [deps] tests: { settle, feeCheck }
 */
async function settle({ bookingId, adminUserId = null, scopedZoneId = null }, deps = {}) {
    const id = Number(bookingId);
    if (!Number.isInteger(id) || id <= 0) throw new ValidationError('bookingId is required');

    const [b] = await loadBookings([id]);
    if (!b || (scopedZoneId && Number(b.zoneId) !== Number(scopedZoneId))) throw new NotFoundError('Order not found');

    let prior;
    try {
        prior = await db.missedPickupSettlement.findOne({ where: { bookingId: id } });
    } catch (err) {
        if (isMissingTable(err)) throw notInstalledError();
        throw err;
    }
    if (prior?.status === 'succeeded') {
        return { alreadySettled: true, settlement: prior.get({ plain: true }) };
    }

    const eligible = await candidateIds({ bookingId: id });
    if (!eligible.length) {
        throw new ValidationError(
            'This order is not an unsettled cancellation after missed pickups (it may have been refunded already, cancelled by the customer or an admin, or paid in cash).',
            { code: 'NOT_ELIGIBLE' }
        );
    }

    const facts = (await loadFeeFacts([id])).get(id) || {};
    const attemptId = facts.attempt ? Number(facts.attempt.id) : null;
    const { row } = await claim(id, { source: 'admin', actorType: 'admin', actorUserId: adminUserId, attemptId });
    if (!row) {
        const done = await db.missedPickupSettlement.findOne({ where: { bookingId: id } });
        return { alreadySettled: true, settlement: done?.get({ plain: true }) || null };
    }

    let result;
    try {
        // Fee charged before the fee ledger existed: ask Stripe whether it was taken on its own
        // (only matters when a captured payment could keep it; a hold is just released).
        let feeTakenSeparately = false;
        let stripeCheck = null;
        if (b.paymentConfirmed && facts.fee > 0 && facts.keptAmount == null && !facts.separateRecorded) {
            stripeCheck = await (deps.feeCheck || feeChargedSeparatelyInStripe)(b, attemptId);
            feeTakenSeparately = Boolean(stripeCheck.charged);
        }
        const noShow = require('../Agent/noShowEnforcementService');
        const run = deps.settle || ((args) => noShow.settlePickupAttemptsExhausted(args));
        result = await run({
            bookingId: id,
            attemptId,
            actorUserId: adminUserId,
            chargeMissingFee: false,
            feeTakenSeparately,
        });
        result = { ...result, stripeFeeCheck: stripeCheck };
    } catch (err) {
        await row.update({ status: 'failed', error: String(err?.message || err).slice(0, 1000) }).catch(() => {});
        throw err;
    }

    const fields = settlementFields(result, { paid: result.prepaid });
    await row.update(fields);
    if (fields.status === 'succeeded') {
        notifyCustomer(b, result);
    } else {
        console.error(`[missedPickupRefund] booking ${id} settle errors: ${fields.error}`);
    }
    return { alreadySettled: false, settlement: row.get({ plain: true }), result };
}

module.exports = {
    list,
    settle,
    recordAutoSettlement,
    describeSettlement,
    findSeparateNoShowCharge,
    candidateIds,
};
