'use strict';

/**
 * Offer leftover on money paid at booking: the card is refunded first, credit used at booking
 * comes back to credit, never more than was paid.   node tests/offerLeftover.test.js
 */

const assert = require('assert');
const { overpaymentAfterRemoval } = require('../services/Agent/onHoldRemovalRefundService');

// leftoverCreditBack lives in bookingPromotionService, which loads the models (needs DB config).
let leftoverCreditBack;
try {
  ({ leftoverCreditBack } = require('../services/promotions/bookingPromotionService'));
} catch {
  leftoverCreditBack = null;
}

const summary = ({ total, discount, totalPaid, creditUsed = 0 }) => ({
  orderSummary: { totalOrderAmount: total, discount },
  paidAtBooking: { totalPaid, creditUsed },
});

// Card only: £30 paid by card at booking (minimum £20 + fee £10), laundry £15, offer worth £15.
// Nothing was left to pay, so £0 came off the invoice: the £15 goes back to the card. The
// customer ends up paying £15, the same as a cash order (£30 bill − £15 offer).
{
  const s = summary({ total: 30, discount: 0, totalPaid: 30 });
  const r = overpaymentAfterRemoval({ held: 30, summary: s, offerLeftover: 15 });
  assert.deepStrictEqual(r, { required: 15, refund: 15 });
  // Run again after the refund: the card holds £15 now, nothing more goes back.
  assert.strictEqual(overpaymentAfterRemoval({ held: 15, summary: s, offerLeftover: 15 }).refund, 0);
  if (leftoverCreditBack) assert.strictEqual(leftoverCreditBack({ summary: s, leftover: 15 }).creditBack, 0);
}

// £25 credit + £5 card at booking, bill £35, £5 came off, £20 leftover:
// card £5 back first, then £15 back to credit; the customer still pays £10.
{
  const s = summary({ total: 35, discount: 5, totalPaid: 30, creditUsed: 25 });
  const r = overpaymentAfterRemoval({ held: 5, summary: s, offerLeftover: 20 });
  assert.deepStrictEqual(r, { required: 10, refund: 5 });
  if (leftoverCreditBack) {
    assert.strictEqual(leftoverCreditBack({ summary: s, leftover: 20 }).creditBack, 15);
  }
  assert.strictEqual(overpaymentAfterRemoval({ held: 0, summary: s, offerLeftover: 20 }).refund, 0);
}

// £10 credit + £20 card, £20 leftover: the card covers all of it, credit stays spent.
{
  const s = summary({ total: 35, discount: 5, totalPaid: 30, creditUsed: 10 });
  assert.strictEqual(overpaymentAfterRemoval({ held: 20, summary: s, offerLeftover: 20 }).refund, 20);
  if (leftoverCreditBack) assert.strictEqual(leftoverCreditBack({ summary: s, leftover: 20 }).creditBack, 0);
}

// Paid fully by credit at booking: no card refund, all of it back to credit.
{
  const s = summary({ total: 30, discount: 0, totalPaid: 30, creditUsed: 30 });
  assert.strictEqual(overpaymentAfterRemoval({ held: 0, summary: s, offerLeftover: 12 }).refund, 0);
  if (leftoverCreditBack) assert.strictEqual(leftoverCreditBack({ summary: s, leftover: 12 }).creditBack, 12);
}

// Without a leftover the minimum rule still holds: what was prepaid stays.
{
  const s = summary({ total: 30, discount: 5, totalPaid: 30 });
  assert.strictEqual(overpaymentAfterRemoval({ held: 30, summary: s }).refund, 0);
}

// Tips charged on their own are never refunded by the leftover.
{
  const s = summary({ total: 35, discount: 0, totalPaid: 30 });
  const r = overpaymentAfterRemoval({ held: 30, separateTips: 5, summary: s, offerLeftover: 15 });
  assert.deepStrictEqual(r, { required: 15, refund: 15 });
}

console.log(`offerLeftover.test.js passed${leftoverCreditBack ? '' : ' (credit part skipped: no DB config)'}`);

// The "not applied" note on a bill paid at booking says where the money goes (card or credit), not "as credit" only.
{
  const src = require('fs').readFileSync(require('path').join(__dirname, '../services/promotions/bookingPromotionService.js'), 'utf8');
  const m = src.match(/const NOT_APPLIED_PAID_AT_BOOKING = '([^']+)'/);
  require('assert').ok(m && /to your card, or to your credit/.test(m[1]) && !/added as credit/.test(m[1]), 'paid-at-booking note names card and credit');
}
