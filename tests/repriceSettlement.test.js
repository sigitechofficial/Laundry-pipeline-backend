'use strict';

/**
 * Paid bills that change price, and failed automatic refunds (no database, no Stripe):
 *   node tests/repriceSettlement.test.js
 */

const assert = require('assert');
const path = require('path');
const { buildPaymentSummary, enrichPaymentSummary } = require('../utils/invoicePaymentSummary');

function stub(rel, exportsObj) {
  const file = require.resolve(path.join(__dirname, '..', rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports: exportsObj };
}

const base = { serviceFee: 20, minimumOrderPayment: 10, driverTip: 0, prepaidDriverTip: 0, currency: 'GBP', currencySymbol: '£' };
const summaryAt = (laundry, extra = {}) => buildPaymentSummary({ laundrySubtotal: laundry, ...base, ...extra });

(async () => {
  // --- amount due counts money already held above the pickup payment ---
  let s = summaryAt(99, { paidAfterBooking: 77 });
  assert.strictEqual(s.amountDueNow, 99 + 20 - 30 - 77); // 12
  assert.strictEqual(s.paidAfterBooking, 77);
  const shown = enrichPaymentSummary(s, { paymentType: 'card', billingPaymentStatus: 'Pending' });
  assert.strictEqual(shown.amountDueNow, 12);
  assert.strictEqual(shown.paidLater.totalPaid, 77, 'bill shows the part already paid');
  // Unchanged when nothing was paid later.
  assert.strictEqual(summaryAt(87).amountDueNow, 77);

  const { decide } = require('../services/payments/repriceSettlementService');

  // Not paid → Pending as before.
  let d = decide({ wasPaid: false, channel: 'card', summary: summaryAt(99), card: null });
  assert.deepStrictEqual([d.action, d.paymentStatus, d.paidAfterBooking], ['unchanged', 'Pending', 0]);

  // Paid 107 (30 pickup + 77 invoice), bill goes to 119 → only 12 due, never 89 again.
  d = decide({ wasPaid: true, channel: 'card', summary: summaryAt(99), card: { held: 107, separateTips: 0, verified: true } });
  assert.strictEqual(d.action, 'balance_due');
  assert.strictEqual(d.paymentStatus, 'Pending');
  assert.strictEqual(d.due, 12);
  assert.strictEqual(summaryAt(99, { paidAfterBooking: d.paidAfterBooking }).amountDueNow, 12);

  // Same price (rounding) → stays Paid.
  d = decide({ wasPaid: true, channel: 'card', summary: summaryAt(87.01), card: { held: 107, separateTips: 0, verified: true } });
  assert.deepStrictEqual([d.action, d.paymentStatus], ['keep_paid', 'Paid']);

  // Cheaper → stays Paid, 12 back to the card.
  d = decide({ wasPaid: true, channel: 'card', summary: summaryAt(75), card: { held: 107, separateTips: 0, verified: true } });
  assert.deepStrictEqual([d.action, d.paymentStatus, d.overpaid], ['overpaid', 'Paid', 12]);

  // Cheaper than the prepaid minimum → the minimum stays (30), the rest back.
  d = decide({ wasPaid: true, channel: 'card', summary: summaryAt(2), card: { held: 107, separateTips: 0, verified: true } });
  assert.strictEqual(d.overpaid, 77);

  // Discount counts.
  d = decide({ wasPaid: true, channel: 'card', summary: summaryAt(99, { discount: 12 }), card: { held: 107, separateTips: 0, verified: true } });
  assert.strictEqual(d.action, 'keep_paid');

  // A tip charged on its own payment is in the total but not in held.
  d = decide({ wasPaid: true, channel: 'card', summary: summaryAt(87, { driverTip: 5 }), card: { held: 107, separateTips: 5, verified: true } });
  assert.strictEqual(d.action, 'keep_paid');

  // Stripe unreadable → stays Paid, no charge.
  d = decide({ wasPaid: true, channel: 'card', summary: summaryAt(150), card: { verified: false } });
  assert.deepStrictEqual([d.action, d.paymentStatus, d.paidAfterBooking], ['unverified', 'Paid', 0]);

  // Balance paid in cash → stays Paid, admin settles.
  d = decide({ wasPaid: true, channel: 'cash', summary: summaryAt(150), card: null });
  assert.deepStrictEqual([d.action, d.paymentStatus], ['cash_review', 'Paid']);

  // Part paid (an earlier rise still due) and the price rises again → only the new gap.
  d = decide({ wasPaid: false, channel: 'card', summary: summaryAt(111), card: { held: 107, separateTips: 0, verified: true }, currentPaidAfter: 77 });
  assert.deepStrictEqual([d.action, d.due], ['balance_due', 24]);
  // ... or drops back below what is held → Paid again, the difference refunded.
  d = decide({ wasPaid: false, channel: 'card', summary: summaryAt(80), card: { held: 107, separateTips: 0, verified: true }, currentPaidAfter: 77 });
  assert.deepStrictEqual([d.action, d.paymentStatus, d.overpaid], ['overpaid', 'Paid', 7]);
  // Part paid and Stripe unreadable → keep the part paid as it was.
  d = decide({ wasPaid: false, channel: 'card', summary: summaryAt(111), card: { verified: false }, currentPaidAfter: 77 });
  assert.deepStrictEqual([d.paymentStatus, d.paidAfterBooking], ['Pending', 77]);

  // --- refund retries ---
  const retry = require('../services/payments/refundRetryService');
  assert.strictEqual(retry.backoffAfter(1), 60e3);
  assert.strictEqual(retry.backoffAfter(2), 5 * 60e3);
  assert.strictEqual(retry.backoffAfter(99), 6 * 60 * 60e3);
  assert.deepStrictEqual(retry.outcomeOf({ refunded: 12 }, 1, 6), { status: 'succeeded' });
  assert.deepStrictEqual(retry.outcomeOf({ skipped: 'nothing_overpaid' }, 1, 6), { status: 'succeeded' });
  assert.deepStrictEqual(retry.outcomeOf({ error: 'Stripe down' }, 1, 6), { status: 'pending', delayMs: 5 * 60e3 });
  assert.deepStrictEqual(retry.outcomeOf({ refunded: 5, partialFailed: true }, 2, 6), { status: 'pending', delayMs: 15 * 60e3 });
  assert.deepStrictEqual(retry.outcomeOf({ error: 'x' }, 6, 6), { status: 'failed' });

  // processDue with stubbed models: claims, recomputes, alerts once at the end.
  const rows = [];
  const alerts = [];
  let refundCalls = [];
  let nextResult = { error: 'Stripe down' };
  const mkRow = (data) => {
    const row = { ...data };
    row.update = async (u) => Object.assign(row, u, { updatedAt: new Date(row.updatedAt.getTime() + 1) });
    row.reload = async () => row;
    return row;
  };
  stub('models', {
    refundRetry: {
      findAll: async () => rows.filter((r) => r.status === 'pending' && r.nextAttemptAt <= new Date(8e15)),
      update: async (u, { where }) => {
        const r = rows.find((x) => x.id === where.id && x.status === where.status);
        if (!r) return [0];
        Object.assign(r, u);
        return [1];
      },
      findOne: async () => null,
      create: async (d) => {
        const r = mkRow({ id: rows.length + 1, refundedAmount: 0, updatedAt: new Date(), ...d });
        rows.push(r);
        return r;
      },
      findByPk: async (id) => rows.find((r) => r.id === id) || null,
    },
    booking: { findByPk: async () => ({ id: 9, orderTrackId: 'T-9' }) },
  });
  stub('services/Agent/invoiceManagementService', { getPaymentSummaryForBooking: async () => summaryAt(75) });
  stub('services/Agent/onHoldRemovalRefundService', {
    refundCardOverpayment: async (bookingId, opts) => {
      refundCalls.push(opts);
      return nextResult;
    },
  });
  stub('services/Admin/adminAlertService', { sendAdminAlert: async (a) => alerts.push(a) });

  const row = await retry.enqueue({ bookingId: 9, payload: { reason: 'Invoice lowered after payment', idempotencyKey: 'reprice-9-a' }, error: 'Stripe down' });
  assert.strictEqual(row.status, 'pending');
  assert.strictEqual(row.maxAttempts, 6);
  let t = new Date(Date.now() + 2 * 60e3);
  for (let i = 1; i <= 6; i += 1) {
    row.nextAttemptAt = new Date(0);
    await retry.processDue(t);
    assert.strictEqual(row.attempts, i);
  }
  assert.strictEqual(row.status, 'failed');
  assert.strictEqual(alerts.length, 1, 'one alert after the last try');
  assert.ok(alerts[0].body.includes('T-9'));
  assert.strictEqual(new Set(refundCalls.map((c) => c.idempotencyKey)).size, 6, 'a new Stripe key per try');
  assert.ok(refundCalls.every((c) => c.queueOnFailure === false && c.summary && c.reason === 'Invoice lowered after payment'));

  // Admin retry: one more try, succeeds.
  nextResult = { refunded: 12 };
  const r = await retry.retryNow(row.id, 1);
  assert.strictEqual(r.status, 'succeeded');
  assert.strictEqual(row.status, 'succeeded');
  assert.strictEqual(Number(row.refundedAmount), 12);
  await assert.rejects(() => retry.retryNow(row.id, 1), /already went through/);

  console.log('repriceSettlement tests passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
