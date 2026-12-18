'use strict';

/**
 * Card money back after on-hold pieces come off the bill ("Don't clean it,
 * return it uncleaned").
 *
 * The pickup capture (prepaid minimum + service fee + prepaid tip) and any
 * invoice balance charge may already hold more than the order now costs. The
 * customer keeps paying at least what was prepaid at pickup (the minimum rule);
 * everything above the new order amount goes back to the card automatically,
 * through the same audited refund as the admin "Refund" tool
 * (adminRefundService.issueRefund, repriced mode): Stripe refund, refund row on
 * the order, customer + shop notified, and the shop's already-credited share
 * above its new earning clawed back.
 *
 * Cash orders: nothing was collected yet, the bill at delivery is already lower.
 */

// Models load lazily, so the pure maths can be tested without config/config.json.
const models = () => require('../../models');

const ORDER_KINDS = new Set(['pickup_prepaid', 'invoice_charge', 'booking_capture', 'card_charge']);

function money(n) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

/**
 * What the order may keep and what goes back.
 * @param {object} p
 * @param {number} p.held        card money still held for the order (captures − refunds, tips excluded)
 * @param {number} p.separateTips booking tips charged on their own card payments (in totalOrderAmount, not in held)
 * @param {object} p.summary     invoice payment summary after the removal
 *                               (orderSummary.totalOrderAmount/discount, paidAtBooking.totalPaid)
 */
function overpaymentAfterRemoval({ held, separateTips = 0, summary, offerLeftover = 0 }) {
  const total = money(summary?.orderSummary?.totalOrderAmount ?? summary?.totalOrderAmount);
  const upfront = money(summary?.paidAtBooking?.totalPaid ?? summary?.totalPaid);
  const discount = money(summary?.orderSummary?.discount ?? summary?.discount);
  const leftover = Math.max(0, money(offerLeftover));
  // At least what was prepaid at pickup stays (minimum rule) — except the part of an offer the
  // invoice could not take because it was already paid: that comes off what was paid.
  const required = leftover > 0
    ? money(total - discount - leftover - separateTips)
    : money(Math.max(upfront, total - discount) - separateTips);
  // Credit that paid at booking covers its part of `required`; the card only has to hold the rest.
  let refund = money(money(held) + money(summary?.paidAtBooking?.creditUsed) - Math.max(0, required));
  // Never more than the card holds: the rest of the leftover goes back to credit (offerLeftover.js).
  if (leftover > 0) refund = Math.min(refund, Math.max(0, money(held)));
  return { required: Math.max(0, required), refund: refund > 0.009 ? money(refund) : 0 };
}

/**
 * Card money the order holds now (Stripe is the source of truth), tips charged on
 * their own kept apart. `verified` is false when a Stripe lookup failed: callers must
 * then never charge more (they could double charge) and never refund on a guess.
 */
async function cardPosition(bookingId) {
  const refunds = require('../Admin/adminRefundService');
  const preview = await refunds.buildRefundPreview(bookingId);
  const charges = preview.charges || [];
  const orderBuckets = charges.filter((b) => b.channel === 'card' && ORDER_KINDS.has(b.kind));
  const held = money(orderBuckets.reduce((s, b) => s + (Number(b.refundable) || 0), 0));
  const separateTips = money(
    charges
      .filter((b) => b.kind === 'booking_tip' && b.channel === 'card')
      .reduce((s, b) => s + (Number(b.refundable) || 0), 0)
  );
  const verified = !charges.some((b) => b.channel === 'card' && (b.status === 'error' || b.status === 'missing'));
  return { held, separateTips, verified };
}

/**
 * Refund what the card holds above what the order now costs. Never throws: a failure
 * is queued for automatic retries (services/payments/refundRetryService.js) and returned.
 * @param {number} bookingId
 * @param {object} opts
 * @param {object} opts.summary   payment summary after the price change
 * @param {string} opts.reason    refund reason (admin list, Stripe metadata)
 * @param {string} opts.why       "for {why}" in the customer / shop messages
 * @param {string} opts.stripeType Stripe metadata type
 * @param {string} opts.idempotencyKey
 * @param {object} [opts.stripeMetadata]
 * @param {Array<{label,amount}>} [opts.emailLines]
 * @param {string} [opts.note]
 * @param {boolean} [opts.queueOnFailure=true]
 */
async function refundCardOverpayment(bookingId, opts = {}) {
  const {
    summary,
    reason,
    why,
    stripeType,
    idempotencyKey,
    stripeMetadata = {},
    emailLines = [],
    note = '',
    queueOnFailure = true,
    offerLeftover = 0,
  } = opts;
  try {
    const { booking, billingDetails } = models();
    const row = await booking.findByPk(bookingId, {
      attributes: ['id', 'paymentType', 'laundryShopId'],
      include: [{ model: billingDetails, as: 'billingDetail', required: false }],
    });
    if (!row) return { skipped: 'not_found' };
    if (String(row.paymentType || '').toLowerCase() !== 'card') return { skipped: 'not_card' };
    if (!summary) return { skipped: 'no_summary' };

    const { held, separateTips, verified } = await cardPosition(bookingId);
    if (!verified) throw new Error('Could not read the card payments from Stripe');
    const { refund, required } = overpaymentAfterRemoval({ held, separateTips, summary, offerLeftover });
    if (refund <= 0) return { skipped: 'nothing_overpaid', held, required };

    // Shop share already credited above its new earning comes back.
    const wallet = require('./agentWalletService');
    const credited = money(await wallet.getNetCommissionForBooking(bookingId));
    const earningNow = money(row.billingDetail?.agentEarning);
    const commissionClawback = credited > 0.009 ? money(Math.max(0, credited - earningNow)) : 0;

    const result = await require('../Admin/adminRefundService').issueRefund(
      bookingId,
      {
        amount: refund,
        reason,
        note: `Automatic: card held ${held.toFixed(2)}, order now needs ${required.toFixed(2)}${note ? ` ${note}` : ''}`,
        idempotencyKey,
        repriced: true,
        commissionClawback,
        why,
        // Stripe refund metadata (values are strings, max 500 chars each).
        stripeType,
        stripeMetadata: { ...stripeMetadata, cardHeld: held.toFixed(2), orderNow: required.toFixed(2) },
        emailLines,
      },
      null
    );
    const out = {
      refunded: refund,
      held,
      required,
      commissionClawback,
      refundId: result?.refund?.id || null,
      replay: !!result?.replay,
    };
    if (result?.refund?.status === 'partial_failed') {
      // Part went back, part failed: the retry recomputes what is still held.
      out.partialFailed = true;
      if (queueOnFailure) out.retryId = await queueRetry(bookingId, opts, 'Part of the card refund failed');
    }
    return out;
  } catch (err) {
    console.error(`[cardOverpaymentRefund] booking ${bookingId}: ${err?.message || err}`);
    const out = { error: err?.message || String(err) };
    if (queueOnFailure) out.retryId = await queueRetry(bookingId, opts, out.error);
    return out;
  }
}

async function queueRetry(bookingId, opts, error) {
  try {
    const { summary, queueOnFailure, ...payload } = opts;
    const row = await require('../payments/refundRetryService').enqueue({ bookingId, payload, error });
    return row?.id || null;
  } catch (e) {
    console.error(`[cardOverpaymentRefund] could not queue a retry for booking ${bookingId}: ${e?.message || e}`);
    return null;
  }
}

/**
 * Refund after on-hold pieces come off the bill.
 * @param {number} bookingId
 * @param {object} opts
 * @param {number[]} opts.holdIds   holds taken off in this round (idempotency)
 * @param {Array<{holdId,label,amount}>} opts.lines what each returned piece took off the bill
 * @param {object} opts.summary     paymentSummary from finalizeInvoiceDraftTotals
 */
async function refundOverpaymentAfterRemoval(bookingId, { holdIds = [], lines = [], summary = null } = {}) {
  const ids = [...new Set(holdIds.map(Number).filter(Boolean))].sort((a, b) => a - b);
  return refundCardOverpayment(bookingId, {
    summary,
    reason: 'On-hold items returned uncleaned',
    why: 'the items returned uncleaned',
    stripeType: 'onhold_removal_refund',
    idempotencyKey: `onhold-removal-${bookingId}-${ids.join('-') || Date.now()}`,
    note: ids.length ? `(holds ${ids.join(', ')})` : '',
    stripeMetadata: {
      holdIds: ids.join(','),
      itemsReturned: (lines || []).map((l) => `${l.label} ${money(l.amount).toFixed(2)}`).join('; ').slice(0, 480),
    },
    emailLines: (lines || []).map((l) => ({ label: `${l.label} (returned uncleaned)`, amount: money(l.amount) })),
  });
}

module.exports = { overpaymentAfterRemoval, cardPosition, refundCardOverpayment, refundOverpaymentAfterRemoval };
