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
function overpaymentAfterRemoval({ held, separateTips = 0, summary }) {
  const total = money(summary?.orderSummary?.totalOrderAmount ?? summary?.totalOrderAmount);
  const upfront = money(summary?.paidAtBooking?.totalPaid ?? summary?.totalPaid);
  const discount = money(summary?.orderSummary?.discount ?? summary?.discount);
  // At least what was prepaid at pickup stays (minimum rule).
  const required = money(Math.max(upfront, total - discount) - separateTips);
  const refund = money(held - Math.max(0, required));
  return { required: Math.max(0, required), refund: refund > 0.009 ? refund : 0 };
}

/**
 * Refund what the card holds above the new order amount. Never throws: a
 * failure is logged and returned, the removal itself stays done.
 * @param {number} bookingId
 * @param {object} opts
 * @param {number[]} opts.holdIds   holds taken off in this round (idempotency)
 * @param {Array<{holdId,label,amount}>} opts.lines what each returned piece took off the bill
 * @param {object} opts.summary     paymentSummary from finalizeInvoiceDraftTotals
 */
async function refundOverpaymentAfterRemoval(bookingId, { holdIds = [], lines = [], summary = null } = {}) {
  try {
    const { booking, billingDetails } = models();
    const row = await booking.findByPk(bookingId, {
      attributes: ['id', 'paymentType', 'laundryShopId'],
      include: [{ model: billingDetails, as: 'billingDetail', required: false }],
    });
    if (!row) return { skipped: 'not_found' };
    if (String(row.paymentType || '').toLowerCase() !== 'card') return { skipped: 'not_card' };
    if (!summary) return { skipped: 'no_summary' };

    const refunds = require('../Admin/adminRefundService');
    const preview = await refunds.buildRefundPreview(bookingId);
    const held = money(
      (preview.charges || [])
        .filter((b) => b.channel === 'card' && ORDER_KINDS.has(b.kind))
        .reduce((s, b) => s + (Number(b.refundable) || 0), 0)
    );
    const separateTips = money(
      (preview.charges || [])
        .filter((b) => b.kind === 'booking_tip' && b.channel === 'card')
        .reduce((s, b) => s + (Number(b.refundable) || 0), 0)
    );
    const { refund, required } = overpaymentAfterRemoval({ held, separateTips, summary });
    if (refund <= 0) return { skipped: 'nothing_overpaid', held, required };

    // Shop share already credited above its new earning comes back.
    const wallet = require('./agentWalletService');
    const credited = money(await wallet.getNetCommissionForBooking(bookingId));
    const earningNow = money(row.billingDetail?.agentEarning);
    const commissionClawback = credited > 0.009 ? money(Math.max(0, credited - earningNow)) : 0;

    const ids = [...new Set(holdIds.map(Number).filter(Boolean))].sort((a, b) => a - b);
    const result = await refunds.issueRefund(
      bookingId,
      {
        amount: refund,
        reason: 'On-hold items returned uncleaned',
        note: `Automatic: card held ${held.toFixed(2)}, order now needs ${required.toFixed(2)}${ids.length ? ` (holds ${ids.join(', ')})` : ''}`,
        idempotencyKey: `onhold-removal-${bookingId}-${ids.join('-') || Date.now()}`,
        repriced: true,
        commissionClawback,
        why: 'the items returned uncleaned',
        // Stripe refund metadata (values are strings, max 500 chars each).
        stripeType: 'onhold_removal_refund',
        stripeMetadata: {
          holdIds: ids.join(','),
          itemsReturned: (lines || []).map((l) => `${l.label} ${money(l.amount).toFixed(2)}`).join('; ').slice(0, 480),
          cardHeld: held.toFixed(2),
          orderNow: required.toFixed(2),
        },
        emailLines: (lines || []).map((l) => ({ label: `${l.label} (returned uncleaned)`, amount: money(l.amount) })),
      },
      null
    );
    return { refunded: refund, held, required, commissionClawback, refundId: result?.refund?.id || null, replay: !!result?.replay };
  } catch (err) {
    console.error(`[onHoldRefund] booking ${bookingId}: ${err?.message || err}`);
    return { error: err?.message || String(err) };
  }
}

module.exports = { overpaymentAfterRemoval, refundOverpaymentAfterRemoval };
