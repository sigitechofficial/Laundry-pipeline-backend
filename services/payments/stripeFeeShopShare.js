'use strict';

/**
 * The shop pays Stripe's fee on its orders' card payments (one fee per payment: at booking,
 * for the balance, for an extra tip or a customer fee).
 *
 * - Only fees marked shopPays: card payments taken after this went live while the setting
 *   "stripeFeeShopPays" was on. Older orders are never charged.
 * - Each payment's fee belongs to one shop: a customer fee charged on its own (no-show,
 *   reschedule, storage, cancellation) to the shop that had the order then and received it;
 *   every other payment to the shop that has the order now. When an order moves to another
 *   shop, the first one gets back what is no longer its to pay.
 * - Never more than the shop earned on that order, so an order it earned nothing on
 *   (cancelled, fully refunded, a ramp order whose laundry went to admin) costs it nothing;
 *   the platform pays what is left. Only when admin refunded or cancelled the order as the
 *   shop's fault does the shop pay the whole fee.
 * - Written to the shop's wallet as its own entry (`stripe_fee` debit). The earning itself is
 *   not changed. If the shop's part gets lower later, the difference comes back as a
 *   `stripe_fee_returned` credit; past entries are never lowered.
 */

const models = () => require('../../models');
const { labelOf } = require('./stripeFeeLabels');

const STRIPE_FEE_REFERENCE = 'stripe_fee';
const STRIPE_FEE_RETURNED_REFERENCE = 'stripe_fee_returned';

const round = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** What the shop pays of an order's fees (pure). Its own fault: all of it. */
function shopFeeFor({ due, earned, shopFault = false }) {
  if (shopFault) return round(Math.max(0, Number(due) || 0));
  return round(Math.max(0, Math.min(Number(due) || 0, Number(earned) || 0)));
}

/** Everything an order brought its shop, from the wallet ledger (credits − clawbacks). */
const EARNED_SQL = `SUM(CASE
  WHEN w.referenceType IN ('booking_commission', 'extra_tip', 'policy_fee_credit', 'outstanding_fee_credit') AND w.type = 'credit' THEN w.amount
  WHEN w.referenceType IN ('commission_clawback', 'extra_tip_clawback', 'policy_fee_clawback') AND w.type = 'debit' THEN -w.amount
  ELSE 0 END)`;
const CHARGED_SQL = `SUM(CASE
  WHEN w.referenceType = '${STRIPE_FEE_REFERENCE}' THEN w.amount
  WHEN w.referenceType = '${STRIPE_FEE_RETURNED_REFERENCE}' THEN -w.amount
  ELSE 0 END)`;

/**
 * The fees shops may pay, each with the shop owner it belongs to (null = no shop had the order).
 * BINARY: the two tables may have different collations.
 */
const feeRowsSql = (only) => `SELECT s.id, s.bookingId, s.type, s.chargeType, s.amount, s.fee, s.currency, s.stripeCreatedAt,
         a.userId AS currentUserId,
         CASE WHEN o.id IS NULL THEN a.userId ELSE o.sourceShopUserId END AS ownerUserId
    FROM stripe_fees s
    JOIN bookings b ON b.id = s.bookingId
    LEFT JOIN addressDbs a ON a.id = b.laundryShopId
    LEFT JOIN customer_outstanding_fees o ON o.sourceBookingId = s.bookingId
         AND BINARY o.stripePaymentIntentId = BINARY s.paymentIntentId
         AND s.chargeType IN ('no_show_fee', 'reschedule_fee', 'storage_fee', 'cancellation_fee')
   WHERE s.shopPays = 1 ${only}`;

/** Fee rows of these orders, oldest first. */
async function feeRows(bookingIds, transaction) {
  const { sequelize } = models();
  return sequelize.query(`${feeRowsSql('AND s.bookingId IN (:bookingIds)')} ORDER BY s.stripeCreatedAt, s.id`, {
    type: sequelize.QueryTypes.SELECT,
    replacements: { bookingIds },
    transaction,
  });
}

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

async function describeCharge(row, orderLabel, transaction) {
  const rows = (await feeRows([row.bookingId], transaction)).filter((r) => Number(r.ownerUserId) === row.ownerUserId);
  const parts = rows.map((r) => `${labelOf(r).toLowerCase()} ${Number(r.fee).toFixed(2)}`).join(' + ');
  const why = row.shopFault ? ', refunded or cancelled because of the shop' : '';
  return `Card processing fee for order #${orderLabel}${why} (${parts})`.slice(0, 255);
}

/** One order: lock, work out the differences again, write them. Safe to run twice at once. */
async function settleOne(bookingId) {
  const { sequelize, booking, wallet } = models();
  return sequelize.transaction(async (transaction) => {
    // The lock on the order makes a second worker wait and then find nothing left to do.
    await booking.findByPk(bookingId, { attributes: ['id'], paranoid: false, transaction, lock: transaction.LOCK.UPDATE });
    const rows = await differences({ bookingIds: [bookingId], transaction });
    for (const row of rows) {
      const orderLabel = row.orderTrackId || bookingId;
      // Nothing is this shop's any more: its own entry knows the currency.
      const currency = row.currency || (await wallet.findOne({
        where: { userId: row.ownerUserId, bookingId, referenceType: STRIPE_FEE_REFERENCE },
        attributes: ['currency'],
        transaction,
      }))?.currency;
      const base = { userId: row.ownerUserId, bookingId, currency };
      if (row.delta > 0) {
        await addTo({
          ...base,
          referenceType: STRIPE_FEE_REFERENCE,
          type: 'debit',
          amount: row.delta,
          description: await describeCharge(row, orderLabel, transaction),
        }, transaction);
      } else {
        await addTo({
          ...base,
          referenceType: STRIPE_FEE_RETURNED_REFERENCE,
          type: 'credit',
          amount: -row.delta,
          description: `Card processing fee given back for order #${orderLabel} (${row.movedAway ? 'another shop has the order' : 'refunded'})`,
        }, transaction);
      }
    }
    return rows.length;
  });
}

/** Shops whose charged fee on an order is not what it should be: [{ bookingId, ownerUserId, delta, … }]. */
async function differences({ bookingIds = null, transaction } = {}) {
  const { sequelize } = models();
  const ofFees = bookingIds ? 'AND s.bookingId IN (:bookingIds)' : '';
  const ofWallet = bookingIds ? 'AND c.bookingId IN (:bookingIds)' : '';
  const rows = await sequelize.query(
    `SELECT k.bookingId, k.userId, k.due, k.currency, b.orderTrackId, a.userId AS currentUserId,
            EXISTS (SELECT 1 FROM booking_refunds r WHERE r.bookingId = k.bookingId AND r.faultBy = 'shop'
                       AND r.status <> 'failed' AND r.deletedAt IS NULL) AS shopFault,
            COALESCE(${EARNED_SQL}, 0) AS earned, COALESCE(${CHARGED_SQL}, 0) AS charged
       FROM (SELECT x.bookingId, x.userId, SUM(x.due) AS due, MAX(x.currency) AS currency
               FROM (SELECT f.bookingId, f.ownerUserId AS userId, f.fee AS due, f.currency
                       FROM (${feeRowsSql(ofFees)}) f WHERE f.ownerUserId IS NOT NULL
                     UNION ALL
                     SELECT c.bookingId, c.userId, 0 AS due, NULL AS currency
                       FROM wallets c
                      WHERE c.referenceType = '${STRIPE_FEE_REFERENCE}' AND c.status = 'completed'
                        AND c.deletedAt IS NULL AND c.bookingId IS NOT NULL ${ofWallet}) x
              GROUP BY x.bookingId, x.userId) k
       JOIN bookings b ON b.id = k.bookingId
       LEFT JOIN addressDbs a ON a.id = b.laundryShopId
       LEFT JOIN wallets w ON w.bookingId = k.bookingId AND w.userId = k.userId
            AND w.status = 'completed' AND w.deletedAt IS NULL
      GROUP BY k.bookingId, k.userId, k.due, k.currency, b.orderTrackId, a.userId`,
    { type: sequelize.QueryTypes.SELECT, replacements: { bookingIds }, transaction }
  );
  return rows
    .map((r) => {
      const isCurrent = Number(r.currentUserId) === Number(r.userId);
      // The fault is that of the shop that has the order.
      const shopFault = isCurrent && Boolean(Number(r.shopFault));
      return {
        bookingId: Number(r.bookingId),
        ownerUserId: Number(r.userId),
        orderTrackId: r.orderTrackId,
        currency: r.currency,
        movedAway: !isCurrent,
        shopFault,
        delta: round(shopFeeFor({ due: r.due, earned: r.earned, shopFault }) - Number(r.charged)),
      };
    })
    .filter((r) => Math.abs(r.delta) >= 0.01);
}

/** Bring the shops' wallets in line with the fees. One failing order does not stop the rest. */
async function applyShopFees({ bookingIds = null } = {}) {
  if (bookingIds && !bookingIds.length) return { changed: 0 };
  let changed = 0;
  for (const bookingId of new Set((await differences({ bookingIds })).map((r) => r.bookingId))) {
    try {
      if (await settleOne(bookingId)) changed += 1;
    } catch (err) {
      console.error(`[stripeFee] booking ${bookingId}: shop fee not written:`, err?.message || err);
    }
  }
  return { changed };
}

/** What is still to be moved in the shops' wallets for this order (0 when settled). */
async function shopPendingFor(bookingId) {
  const rows = await differences({ bookingIds: [Number(bookingId)] });
  return round(rows.reduce((t, r) => t + r.delta, 0));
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

/** The shops charged for one order, when it changed shop: [{ name, paid }], most first. */
async function shopsCharged(bookingId) {
  const { sequelize } = models();
  const rows = await sequelize.query(
    `SELECT w.userId, ${CHARGED_SQL} AS paid,
            (SELECT bi.shopName FROM addressDbs a JOIN bussinessInformations bi ON bi.shopAddressId = a.id
              WHERE a.userId = w.userId AND a.addressType = 'LaundaryShopAddress' LIMIT 1) AS name
       FROM wallets w
      WHERE w.bookingId = :bookingId AND w.status = 'completed' AND w.deletedAt IS NULL
        AND w.referenceType IN ('${STRIPE_FEE_REFERENCE}', '${STRIPE_FEE_RETURNED_REFERENCE}')
      GROUP BY w.userId ORDER BY paid DESC`,
    { type: sequelize.QueryTypes.SELECT, replacements: { bookingId: Number(bookingId) } }
  );
  return rows.map((r) => ({ name: r.name || null, paid: round(r.paid) })).filter((r) => r.paid > 0);
}

/**
 * For the shop app, about the shop that has the order: Map bookingId → { rows, due, paid }.
 * rows = each card payment whose fee is this shop's; due = their sum; paid = what it was charged.
 */
async function forShopOrders(bookingIds) {
  const ids = (bookingIds || []).map(Number).filter(Boolean);
  if (!ids.length) return new Map();
  const { sequelize } = models();
  const [fees, customerFees, charged] = await Promise.all([
    feeRows(ids),
    // No-show, reschedule, cancellation and storage fees this shop keeps on the order.
    sequelize.query(
      `SELECT w.bookingId, SUM(CASE WHEN w.type = 'credit' THEN w.amount ELSE -w.amount END) AS amount
         FROM wallets w
         JOIN bookings b ON b.id = w.bookingId
         JOIN addressDbs a ON a.id = b.laundryShopId AND a.userId = w.userId
        WHERE w.bookingId IN (:ids) AND w.status = 'completed' AND w.deletedAt IS NULL
          AND w.referenceType IN ('policy_fee_credit', 'policy_fee_clawback')
        GROUP BY w.bookingId`,
      { type: sequelize.QueryTypes.SELECT, replacements: { ids } }
    ),
    sequelize.query(
      `SELECT w.bookingId, ${CHARGED_SQL} AS paid
         FROM wallets w
         JOIN bookings b ON b.id = w.bookingId
         JOIN addressDbs a ON a.id = b.laundryShopId AND a.userId = w.userId
        WHERE w.bookingId IN (:ids) AND w.status = 'completed' AND w.deletedAt IS NULL
          AND w.referenceType IN ('${STRIPE_FEE_REFERENCE}', '${STRIPE_FEE_RETURNED_REFERENCE}')
        GROUP BY w.bookingId`,
      { type: sequelize.QueryTypes.SELECT, replacements: { ids } }
    ),
  ]);
  const paid = new Map(charged.map((r) => [Number(r.bookingId), round(r.paid)]));
  const kept = new Map(customerFees.map((r) => [Number(r.bookingId), Math.max(0, round(r.amount))]));
  const out = new Map();
  for (const f of fees) {
    if (f.ownerUserId == null || Number(f.ownerUserId) !== Number(f.currentUserId)) continue;
    const id = Number(f.bookingId);
    if (!out.has(id)) out.set(id, { rows: [], due: 0, paid: paid.get(id) || 0, customerFees: kept.get(id) || 0 });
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
  shopsCharged,
};
