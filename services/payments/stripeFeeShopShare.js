'use strict';

/**
 * The shop pays Stripe's fee on its orders' card payments (one fee per payment: at booking,
 * for the balance, for an extra tip or a customer fee).
 *
 * - Only fees marked shopPays: card payments taken after this went live while the setting
 *   "stripeFeeShopPays" was on. Older orders are never charged.
 * - Never more than the shop earned on that order, so an order it earned nothing on
 *   (cancelled, fully refunded, a ramp order whose laundry went to admin) costs it nothing;
 *   the platform pays what is left.
 * - Written to the shop's wallet as its own entry (`stripe_fee` debit). The earning itself is
 *   not changed. If a later refund lowers what the shop may be charged, the difference comes
 *   back as a `stripe_fee_returned` credit; past entries are never lowered.
 */

const models = () => require('../../models');
const { labelOf } = require('./stripeFeeLabels');

const STRIPE_FEE_REFERENCE = 'stripe_fee';
const STRIPE_FEE_RETURNED_REFERENCE = 'stripe_fee_returned';

const round = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** What the shop pays of an order's fees (pure). */
function shopFeeFor({ due, earned }) {
  return round(Math.max(0, Math.min(Number(due) || 0, Number(earned) || 0)));
}

/** Everything an order brought its shop, from the wallet ledger (credits − clawbacks). */
const EARNED_SQL = `SUM(CASE
  WHEN w.referenceType IN ('booking_commission', 'extra_tip', 'policy_fee_credit', 'outstanding_fee_credit') AND w.type = 'credit' THEN w.amount
  WHEN w.referenceType IN ('commission_clawback', 'extra_tip_clawback') AND w.type = 'debit' THEN -w.amount
  ELSE 0 END)`;
const CHARGED_SQL = `SUM(CASE
  WHEN w.referenceType = '${STRIPE_FEE_REFERENCE}' THEN w.amount
  WHEN w.referenceType = '${STRIPE_FEE_RETURNED_REFERENCE}' THEN -w.amount
  ELSE 0 END)`;

/** Add an amount to the shop's one row of this type for the order (created when missing). */
async function addTo({ userId, bookingId, referenceType, type, amount, currency, description }, transaction) {
  const { wallet } = models();
  const [row, created] = await wallet.findOrCreate({
    where: { userId, bookingId, referenceType },
    defaults: { amount, currency, type, status: 'completed', description },
    transaction,
  });
  if (!created) await row.update({ amount: round(Number(row.amount) + amount), description }, { transaction });
}

async function describeCharge(bookingId, orderLabel) {
  const rows = await models().stripeFee.findAll({
    where: { bookingId, shopPays: true },
    order: [['stripeCreatedAt', 'ASC'], ['id', 'ASC']],
    raw: true,
  });
  const parts = rows.map((r) => `${labelOf(r).toLowerCase()} ${Number(r.fee).toFixed(2)}`).join(' + ');
  return `Card processing fee for order #${orderLabel} (${parts})`.slice(0, 255);
}

/** One order: lock, work out the difference again, write it. Safe to run twice at once. */
async function settleOne(bookingId) {
  const { sequelize, booking } = models();
  return sequelize.transaction(async (transaction) => {
    // The lock on the order makes a second worker wait and then find nothing left to do.
    await booking.findByPk(bookingId, { attributes: ['id'], paranoid: false, transaction, lock: transaction.LOCK.UPDATE });
    const [row] = await differences({ bookingIds: [bookingId], transaction });
    if (!row) return 0;
    const orderLabel = row.orderTrackId || bookingId;
    const base = { userId: row.ownerUserId, bookingId, currency: row.currency };
    if (row.delta > 0) {
      await addTo({
        ...base,
        referenceType: STRIPE_FEE_REFERENCE,
        type: 'debit',
        amount: row.delta,
        description: await describeCharge(bookingId, orderLabel),
      }, transaction);
    } else {
      await addTo({
        ...base,
        referenceType: STRIPE_FEE_RETURNED_REFERENCE,
        type: 'credit',
        amount: -row.delta,
        description: `Card processing fee given back for order #${orderLabel} (refunded)`,
      }, transaction);
    }
    return row.delta;
  });
}

/** Orders whose charged fee is not what it should be: [{ bookingId, ownerUserId, delta, … }]. */
async function differences({ bookingIds = null, transaction } = {}) {
  const { sequelize } = models();
  const only = bookingIds ? 'AND s.bookingId IN (:bookingIds)' : '';
  const rows = await sequelize.query(
    `SELECT f.bookingId, f.due, f.currency, b.orderTrackId, a.userId AS ownerUserId,
            COALESCE(${EARNED_SQL}, 0) AS earned, COALESCE(${CHARGED_SQL}, 0) AS charged
       FROM (SELECT s.bookingId, SUM(s.fee) AS due, MAX(s.currency) AS currency
               FROM stripe_fees s WHERE s.shopPays = 1 ${only} GROUP BY s.bookingId) f
       JOIN bookings b ON b.id = f.bookingId
       JOIN addressDbs a ON a.id = b.laundryShopId
       LEFT JOIN wallets w ON w.bookingId = f.bookingId AND w.userId = a.userId
            AND w.status = 'completed' AND w.deletedAt IS NULL
      WHERE a.userId IS NOT NULL
      GROUP BY f.bookingId, f.due, f.currency, b.orderTrackId, a.userId`,
    { type: sequelize.QueryTypes.SELECT, replacements: { bookingIds }, transaction }
  );
  return rows
    .map((r) => ({
      bookingId: Number(r.bookingId),
      ownerUserId: Number(r.ownerUserId),
      orderTrackId: r.orderTrackId,
      currency: r.currency,
      delta: round(shopFeeFor({ due: r.due, earned: r.earned }) - Number(r.charged)),
    }))
    .filter((r) => Math.abs(r.delta) >= 0.01);
}

/** Bring the shops' wallets in line with the fees. One failing order does not stop the rest. */
async function applyShopFees({ bookingIds = null } = {}) {
  if (bookingIds && !bookingIds.length) return { changed: 0 };
  let changed = 0;
  for (const row of await differences({ bookingIds })) {
    try {
      if (await settleOne(row.bookingId)) changed += 1;
    } catch (err) {
      console.error(`[stripeFee] booking ${row.bookingId}: shop fee not written:`, err?.message || err);
    }
  }
  return { changed };
}

/** What is still to be moved in the shop's wallet for this order (0 when settled). */
async function shopPendingFor(bookingId) {
  const [row] = await differences({ bookingIds: [Number(bookingId)] });
  return row ? row.delta : 0;
}

/** Map bookingId → fee the shops paid (entries less what was given back). */
async function paidByShop(bookingIds) {
  const ids = (bookingIds || []).map(Number).filter(Boolean);
  if (!ids.length) return new Map();
  const { sequelize } = models();
  const rows = await sequelize.query(
    `SELECT w.bookingId, ${CHARGED_SQL} AS paid FROM wallets w
      WHERE w.bookingId IN (:ids) AND w.status = 'completed' AND w.deletedAt IS NULL
        AND w.referenceType IN ('${STRIPE_FEE_REFERENCE}', '${STRIPE_FEE_RETURNED_REFERENCE}')
      GROUP BY w.bookingId`,
    { type: sequelize.QueryTypes.SELECT, replacements: { ids } }
  );
  return new Map(rows.map((r) => [Number(r.bookingId), round(r.paid)]));
}

/**
 * For the shop app: Map bookingId → { rows, due, paid }.
 * rows = each card payment and its fee; due = their sum; paid = what the shop was charged.
 */
async function forShopOrders(bookingIds) {
  const ids = (bookingIds || []).map(Number).filter(Boolean);
  if (!ids.length) return new Map();
  const [fees, paid] = await Promise.all([
    models().stripeFee.findAll({
      where: { bookingId: ids, shopPays: true },
      order: [['stripeCreatedAt', 'ASC'], ['id', 'ASC']],
      raw: true,
    }),
    paidByShop(ids),
  ]);
  const out = new Map();
  for (const f of fees) {
    const id = Number(f.bookingId);
    if (!out.has(id)) out.set(id, { rows: [], due: 0, paid: paid.get(id) || 0 });
    const entry = out.get(id);
    entry.rows.push({ label: labelOf(f), amount: Number(f.amount), fee: Number(f.fee), at: f.stripeCreatedAt });
    entry.due = round(entry.due + Number(f.fee));
  }
  return out;
}

module.exports = {
  STRIPE_FEE_REFERENCE,
  STRIPE_FEE_RETURNED_REFERENCE,
  shopFeeFor,
  applyShopFees,
  shopPendingFor,
  paidByShop,
  forShopOrders,
};
