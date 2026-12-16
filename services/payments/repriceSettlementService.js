'use strict';

/**
 * What happens to the money when a bill changes after it was paid.
 *
 * Before: every invoice update (shop "Update invoice", driver adding services, admin
 * invoice edit) set the bill back to "Pending". The amount due ignores the invoice
 * balance already charged, so the auto-charge / out-for-delivery retry could charge the
 * whole balance a second time.
 *
 * Now the writers ask planAfterReprice() for the status instead:
 *   - bill was not paid           → Pending, as before.
 *   - paid by card, Stripe agrees the order holds enough (± 2p) → stays Paid.
 *   - paid by card, the order now costs more → Pending with paidAfterBooking set, so
 *     only the difference is due; the auto-charge is rescheduled for it.
 *   - paid by card, the order now costs less → stays Paid, the difference goes back to
 *     the card (same audited refund as on-hold removals; queued for retries if it fails).
 *   - Stripe could not be read      → status kept (never risk a double charge) + admin alert.
 *   - part paid (an earlier rise still due) → checked against Stripe the same way.
 *   - balance was paid in cash      → stays Paid + admin alert to settle the difference
 *     by hand (cash is never moved automatically).
 *
 * Models load lazily, so decide() can be tested without config/config.json.
 */

const models = () => require('../../models');

const TOLERANCE = 0.02;

function money(n) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

const isPaid = (status) => String(status || '').trim().toLowerCase() === 'paid';

/**
 * Pure decision.
 * @param {object} p
 * @param {boolean} p.wasPaid
 * @param {'card'|'cash'} p.channel  how the balance was / will be paid
 * @param {object} p.summary         payment summary at the new price
 * @param {{held:number, separateTips:number, verified:boolean}|null} p.card Stripe position (card only)
 * @param {number} [p.currentPaidAfter] billingDetails.paidAfterBooking now
 */
function decide({ wasPaid, channel, summary, card, currentPaidAfter = 0 }) {
  const total = money(summary?.orderSummary?.totalOrderAmount);
  const discount = money(summary?.orderSummary?.discount);
  const upfront = money(summary?.paidAtBooking?.totalPaid);

  // Part-paid (an earlier price rise still due) is checked against Stripe like paid.
  const partPaid = money(currentPaidAfter) > 0.009;
  if (!wasPaid && !partPaid) {
    return { action: 'unchanged', paymentStatus: 'Pending', paidAfterBooking: 0 };
  }
  if (channel === 'cash') {
    return { action: 'cash_review', paymentStatus: 'Paid', paidAfterBooking: 0, newTotal: money(total - discount) };
  }
  if (!card || !card.verified) {
    // Keep what was there: never risk charging again on a guess.
    return wasPaid
      ? { action: 'unverified', paymentStatus: 'Paid', paidAfterBooking: 0, newTotal: money(total - discount) }
      : { action: 'unverified', paymentStatus: 'Pending', paidAfterBooking: money(currentPaidAfter), newTotal: money(total - discount) };
  }
  // Credit that paid at booking is money the order holds too: without it a price rise would
  // charge the card for what the credit already paid.
  const held = money(money(card.held) + money(summary?.paidAtBooking?.creditUsed));
  const separateTips = money(card.separateTips);
  // At least what was prepaid at pickup stays (minimum rule), as for on-hold removals.
  const required = money(Math.max(upfront, total - discount) - separateTips);
  const diff = money(required - held);
  if (diff > TOLERANCE) {
    // amountDueNow = total − upfront − discount − paidAfterBooking = required − held.
    const paidAfterBooking = money(Math.max(0, held + separateTips - upfront));
    return { action: 'balance_due', paymentStatus: 'Pending', paidAfterBooking, due: diff, held, required };
  }
  if (diff < -TOLERANCE) {
    return { action: 'overpaid', paymentStatus: 'Paid', paidAfterBooking: 0, overpaid: money(-diff), held, required };
  }
  return { action: 'keep_paid', paymentStatus: 'Paid', paidAfterBooking: 0, held, required };
}

/**
 * Read what decide() needs. Call after the new totals are computed and BEFORE the
 * billing row is written (it reads the old payment status).
 * @returns {Promise<object>} plan: decide() + { wasPaid, channel }
 */
async function planAfterReprice(bookingId, summary) {
  const { booking, billingDetails } = models();
  const [bookingRow, billing] = await Promise.all([
    booking.findByPk(bookingId, { attributes: ['id', 'paymentType', 'balanceCollectedVia', 'balancePaymentMethod'] }),
    billingDetails.findOne({ where: { bookingId }, attributes: ['id', 'paymentStatus', 'paidAfterBooking'] }),
  ]);
  const wasPaid = isPaid(billing?.paymentStatus);
  const channel =
    String(bookingRow?.paymentType || 'card').toLowerCase() === 'cash' || bookingRow?.balanceCollectedVia === 'cash'
      ? 'cash'
      : 'card';
  let card = null;
  if ((wasPaid || money(billing?.paidAfterBooking) > 0.009) && channel === 'card') {
    try {
      card = await require('../Agent/onHoldRemovalRefundService').cardPosition(bookingId);
    } catch (err) {
      console.error(`[reprice] booking ${bookingId}: Stripe position unavailable: ${err?.message || err}`);
      card = { verified: false };
    }
  }
  const plan = decide({ wasPaid, channel, summary, card, currentPaidAfter: billing?.paidAfterBooking });
  return { ...plan, wasPaid, channel };
}

/** Billing fields the writer puts in its update: { paymentStatus, paidAfterBooking }. */
function billingFields(plan) {
  return { paymentStatus: plan.paymentStatus, paidAfterBooking: plan.paidAfterBooking };
}

async function alert(bookingId, title, body) {
  try {
    const { sendAdminAlert } = require('../Admin/adminAlertService');
    await sendAdminAlert({
      alertType: 'payment_review',
      title,
      body,
      bookingId,
      data: { type: 'payment_review', bookingId: String(bookingId) },
    });
  } catch (err) {
    console.error(`[reprice] alert failed for booking ${bookingId}: ${err?.message || err}`);
  }
}

/**
 * After the billing row is written: refund the overpayment, schedule the charge for the
 * difference, or tell the admins. Never throws.
 * @param {number} bookingId
 * @param {object} plan  from planAfterReprice
 * @param {{ source: string, summary?: object }} opts  source: 'shop_invoice_update' | 'driver_services' | 'admin_invoice_update'
 */
async function applyAfterReprice(bookingId, plan, { source = 'invoice_update', summary = null } = {}) {
  try {
    if (!plan || plan.action === 'unchanged' || plan.action === 'keep_paid') return { action: plan?.action || 'unchanged' };
    const { booking } = models();
    const row = await booking.findByPk(bookingId, { attributes: ['id', 'orderTrackId', 'autoChargeStatus'] });
    const order = row?.orderTrackId || bookingId;

    if (plan.action === 'overpaid') {
      const invoice = require('../Agent/invoiceManagementService');
      const fresh = summary || (await invoice.getPaymentSummaryForBooking(bookingId));
      const refund = await require('../Agent/onHoldRemovalRefundService').refundCardOverpayment(bookingId, {
        summary: fresh,
        reason: 'Invoice lowered after payment',
        why: 'the lower invoice',
        stripeType: 'invoice_reprice_refund',
        // Same state → same key: a double submit never refunds twice.
        idempotencyKey: `reprice-${bookingId}-${Math.round(plan.held * 100)}-${Math.round(plan.required * 100)}`,
        stripeMetadata: { source },
      });
      return { action: 'overpaid', refund };
    }

    if (plan.action === 'balance_due') {
      // The earlier charge left autoChargeStatus "succeeded": schedule the difference.
      await booking.update({ autoChargeStatus: 'none', autoChargeDueAt: null }, { where: { id: bookingId } });
      const flags = await require('../Agent/invoiceAutoChargeService')
        .scheduleInvoiceAutoCharge(bookingId, { forceReschedule: true })
        .catch((err) => {
          console.error(`[reprice] schedule failed for booking ${bookingId}: ${err?.message || err}`);
          return null;
        });
      return { action: 'balance_due', due: plan.due, flags };
    }

    if (plan.action === 'cash_review') {
      await alert(
        bookingId,
        'Paid order changed (cash)',
        `Order ${order} was paid and its bill changed to ${plan.newTotal.toFixed(2)} (${source.replace(/_/g, ' ')}). The balance was paid in cash: settle any difference with the customer by hand.`
      );
      return { action: 'cash_review' };
    }

    if (plan.action === 'unverified') {
      await alert(
        bookingId,
        'Paid order changed — check payment',
        `Order ${order} was paid and its bill changed to ${plan.newTotal.toFixed(2)} (${source.replace(/_/g, ' ')}), but Stripe could not be read to compare. The order stays Paid (no new charge): check the payment and charge or refund the difference by hand.`
      );
      return { action: 'unverified' };
    }
    return { action: plan.action };
  } catch (err) {
    console.error(`[reprice] booking ${bookingId}: ${err?.message || err}`);
    return { action: plan?.action, error: err?.message || String(err) };
  }
}

module.exports = { decide, planAfterReprice, billingFields, applyAfterReprice, TOLERANCE };
