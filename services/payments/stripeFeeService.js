'use strict';

/**
 * What Stripe kept on each order's card payments.
 *
 * Stripe is the only one who knows the real fee (it depends on the card), so it is read from
 * Stripe's balance transactions and never estimated. They are read a few seconds after each
 * payment, refund or shop earning (syncSoon) and every few minutes for anything missed; the
 * first run reads all of them. This only reads from Stripe.
 *
 * The shop pays the fee out of what it earned on the order (stripeFeeShopShare.js); the
 * platform pays the rest. A refund does not give the fee back, so refunded and cancelled
 * orders have a cost too.
 */

const { labelOf } = require('./stripeFeeLabels');
const { applyShopFees, shopPendingFor, paidByShop, shopsCharged } = require('./stripeFeeShopShare');

const models = () => require('../../models');

/** Long enough for the payment's own request to finish and store the order's money. */
const SOON_MS = 5e3;
const INTERVAL_MS = Number(process.env.STRIPE_FEE_SYNC_INTERVAL_MS) || 5 * 60e3;
/** Each run reads again from a little before the last one, so nothing falls between two runs. */
const OVERLAP_SECONDS = 60 * 60;

const major = (cents) => Math.round(Number(cents) || 0) / 100;
const round = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** Balance transaction (data.source expanded) → row without a checked booking, or null. */
function rowFromTransaction(txn) {
  const source = txn?.source && typeof txn.source === 'object' ? txn.source : null;
  if (!txn?.id || !source) return null;
  // Payouts, transfers to shops and top-ups are not order payments.
  if (!['charge', 'refund', 'dispute'].includes(source.object)) return null;
  const pi = source.payment_intent;
  const meta = source.metadata || {};
  return {
    balanceTransactionId: txn.id,
    type: String(txn.type || source.object).slice(0, 40),
    chargeType: meta.chargeType || null,
    paymentIntentId: (typeof pi === 'string' ? pi : pi?.id) || null,
    amount: major(txn.amount),
    fee: major(txn.fee),
    net: major(txn.net),
    currency: String(txn.currency || '').toUpperCase(),
    stripeCreatedAt: new Date(txn.created * 1000),
    // The shop can pay a payment's fee, in its own currency. Dispute fees stay with the platform.
    isPayment: source.object === 'charge' && (!source.currency || source.currency === txn.currency),
    claimedBookingId: Number(meta.bookingId) || null,
    claimedTrackId: meta.orderTrackId || null,
  };
}

/**
 * The booking of each row. The payment itself decides when the booking knows it; otherwise the
 * order number written on the payment must match too, because a test Stripe account can be
 * shared by several databases whose ids overlap.
 */
async function matchBookings(rows) {
  const { booking, stripeFee, tip } = models();
  const intents = [...new Set(rows.map((r) => r.paymentIntentId).filter(Boolean))];
  const claimed = [...new Set(rows.map((r) => r.claimedBookingId).filter(Boolean))];
  const [byIntent, byId, known, tips] = await Promise.all([
    intents.length
      ? booking.findAll({ where: { paymentIntentId: intents }, attributes: ['id', 'paymentIntentId'], paranoid: false, raw: true })
      : [],
    claimed.length
      ? booking.findAll({ where: { id: claimed }, attributes: ['id', 'orderTrackId'], paranoid: false, raw: true })
      : [],
    intents.length
      ? stripeFee.findAll({ where: { paymentIntentId: intents }, attributes: ['bookingId', 'paymentIntentId'], raw: true })
      : [],
    // An extra tip after delivery is charged without the order number on it.
    intents.length
      ? tip.findAll({ where: { stripePaymentIntentId: intents }, attributes: ['bookingId', 'stripePaymentIntentId'], raw: true })
      : [],
  ]);
  const tipOf = new Map(tips.map((t) => [t.stripePaymentIntentId, t.bookingId]));
  const ofIntent = new Map([...tipOf, ...known.map((k) => [k.paymentIntentId, k.bookingId]), ...byIntent.map((b) => [b.paymentIntentId, b.id])]);
  const trackOf = new Map(byId.map((b) => [Number(b.id), b.orderTrackId]));
  const out = [];
  // Oldest first: a refund or dispute without its own order number follows its payment.
  for (const row of [...rows].sort((a, b) => a.stripeCreatedAt - b.stripeCreatedAt)) {
    const { claimedBookingId, claimedTrackId, ...fields } = row;
    let bookingId = ofIntent.get(row.paymentIntentId) || null;
    if (!bookingId && claimedBookingId && claimedTrackId && trackOf.get(claimedBookingId) === claimedTrackId) {
      bookingId = claimedBookingId;
    }
    if (!bookingId) continue;
    if (row.paymentIntentId) ofIntent.set(row.paymentIntentId, bookingId);
    const chargeType = fields.chargeType || (tipOf.has(row.paymentIntentId) ? 'extra_tip' : null);
    out.push({ ...fields, chargeType, bookingId: Number(bookingId) });
  }
  return out;
}

/**
 * Decide once, when a fee is first stored, whether the shop pays it. Payments older than the
 * first import are history and stay with the platform.
 */
async function markPayer(rows) {
  const [on, firstImport] = await Promise.all([
    require('../Admin/runtimeSettingsService').getBoolean('stripeFeeShopPays'),
    models().stripeFee.min('createdAt'),
  ]);
  const from = firstImport ? new Date(firstImport) : new Date();
  return rows.map(({ isPayment, ...row }) => ({ ...row, shopPays: Boolean(on && isPayment && row.stripeCreatedAt >= from) }));
}

/** Start of the last complete run in this process; the database answers after a restart. */
let lastRunStart = null;

async function readSince(listPage) {
  const since = lastRunStart || (await models().stripeFee.max('stripeCreatedAt'));
  const params = { limit: 100, expand: ['data.source'] };
  if (since) params.created = { gte: Math.floor(new Date(since).getTime() / 1000) - OVERLAP_SECONDS };
  const txns = [];
  let page;
  do {
    page = await listPage(txns.length ? { ...params, starting_after: txns[txns.length - 1].id } : params);
    txns.push(...page.data);
  } while (page.has_more && page.data.length);
  return txns;
}

/**
 * Read the new Stripe transactions and store the ones that belong to an order.
 * Rows are written oldest first after everything was read, so a run that stops half way is
 * picked up by the next one. Storing the same transaction twice changes nothing.
 */
async function sync({ listPage = null } = {}) {
  const startedAt = new Date();
  const read = listPage || require('../../controllers/stripe').listBalanceTransactions;
  const txns = await readSince(read);
  const rows = txns.map(rowFromTransaction).filter(Boolean);
  const matched = await markPayer(await matchBookings(rows));
  for (let i = 0; i < matched.length; i += 200) {
    await models().stripeFee.bulkCreate(matched.slice(i, i + 200), {
      // shopPays is left alone: a changed setting must not rewrite fees already stored.
      updateOnDuplicate: ['amount', 'fee', 'net', 'updatedAt'],
    });
  }
  lastRunStart = startedAt;
  return { read: txns.length, stored: matched.length };
}

/** The Stripe fees of one order, for the admin's order page. */
async function forBooking(bookingId) {
  const rows = await models().stripeFee.findAll({
    where: { bookingId: Number(bookingId) },
    order: [['stripeCreatedAt', 'ASC'], ['id', 'ASC']],
    raw: true,
  });
  const total = round(rows.reduce((t, r) => t + Number(r.fee), 0));
  const [paid, shopPending, shopFault, shops] = await Promise.all([
    paidByShop([bookingId]),
    shopPendingFor(bookingId),
    models().bookingRefund.count({ where: { bookingId: Number(bookingId), faultBy: 'shop', status: ['succeeded', 'partial_failed'] } }),
    shopsCharged(bookingId),
  ]);
  const shopPaid = paid.get(Number(bookingId)) || 0;
  return {
    total,
    // Marked for the shop; it is charged when it earns on the order, never above its earning.
    shopDue: round(rows.reduce((t, r) => t + (r.shopPays ? Number(r.fee) : 0), 0)),
    shopPaid,
    // Decided but not yet in the shop's wallet; the job moves it within seconds.
    shopPending,
    // Admin refunded or cancelled it as the shop's fault: the shop pays all of it.
    shopFault: shopFault > 0,
    // Who paid how much, when the order changed shop (one shop: shopPaid says it).
    shops: shops.length > 1 ? shops : [],
    platformPaid: round(total - shopPaid),
    currency: rows[0]?.currency || null,
    rows: rows.map((r) => ({
      id: r.id,
      label: labelOf(r),
      isRefund: /refund/.test(r.type),
      amount: Number(r.amount),
      fee: Number(r.fee),
      net: Number(r.net),
      at: r.stripeCreatedAt,
    })),
  };
}

/** Map bookingId → { total, shop, platform }: the order's Stripe fees and who paid them. */
async function splitByBooking(bookingIds) {
  const ids = (bookingIds || []).map(Number).filter(Boolean);
  if (!ids.length) return new Map();
  const { stripeFee, sequelize } = models();
  const [rows, paid] = await Promise.all([
    stripeFee.findAll({
      where: { bookingId: ids },
      attributes: ['bookingId', [sequelize.fn('SUM', sequelize.col('fee')), 'fee']],
      group: ['bookingId'],
      raw: true,
    }),
    paidByShop(ids),
  ]);
  return new Map(
    rows.map((r) => {
      const id = Number(r.bookingId);
      const total = round(r.fee);
      const shop = paid.get(id) || 0;
      return [id, { total, shop, platform: round(total - shop) }];
    })
  );
}

let timer = null;
let soon = null;
let running = false;
let runAgain = false;

/** One run at a time; a call during a run makes one more run follow it. */
async function runJob() {
  if (running) {
    runAgain = true;
    return;
  }
  running = true;
  try {
    await sync();
    await applyShopFees();
  } catch (err) {
    console.error('[stripeFee] sync error:', err?.message || err);
  } finally {
    running = false;
  }
  if (runAgain) {
    runAgain = false;
    syncSoon();
  }
}

/**
 * Card money or the shop's earning just moved: read the fee in a few seconds instead of at the
 * next interval. Calls close together share one run. Does nothing where the job is not running
 * (scripts, tests).
 */
function syncSoon() {
  if (!timer || soon) return;
  soon = setTimeout(() => {
    soon = null;
    runJob();
  }, SOON_MS);
  soon.unref?.();
}

function startStripeFeeSyncJob() {
  if (timer) return;
  if (!process.env.STRIPE_SECRET_KEY) {
    console.log('[stripeFee] no Stripe key, not scheduled');
    return;
  }
  runJob();
  timer = setInterval(runJob, INTERVAL_MS);
  console.log(`[stripeFee] scheduled every ${INTERVAL_MS / 1000}s`);
}

module.exports = { rowFromTransaction, labelOf, sync, forBooking, splitByBooking, syncSoon, startStripeFeeSyncJob };
