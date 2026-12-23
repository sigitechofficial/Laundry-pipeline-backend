'use strict';

/** Customer bill lines, totals and notes.   node utils/invoiceBill.test.js */

const assert = require('assert');
const { buildPaymentSummaryForBooking, enrichPaymentSummary } = require('./invoicePaymentSummary');
const { buildInvoiceBill } = require('./invoiceBill');

const line = (bill, key) => bill.lines.find((l) => l.key === key);
const keys = (bill) => bill.lines.map((l) => l.key);
// The booking zone's currency, passed in by the caller (no default in the utils).
const GBP = { currency: 'GBP', currencySymbol: '£' };

// Order 1802-449217: card, laundry £89, fee £10, £20 minimum + £10 fee paid at booking,
// "£50 off each item" worth £89 but limited to the £69 still to pay.
{
  const ps = enrichPaymentSummary(
    buildPaymentSummaryForBooking('card', { ...GBP, laundrySubtotal: 89, serviceFee: 10, minimumOrderPayment: 20, driverTip: 0, discount: 69 }),
    { paymentType: 'card', billingPaymentStatus: 'Pending' }
  );
  const bill = buildInvoiceBill(ps, { offerWorth: 89, promotionDiscount: 69 });
  assert.deepStrictEqual(keys(bill), ['laundry', 'serviceFee', 'totalBeforeDiscount', 'discount', 'totalAfterDiscount', 'paidAtBooking', 'leftToPay']);
  assert.strictEqual(line(bill, 'totalBeforeDiscount').amount, 99);
  assert.strictEqual(line(bill, 'discount').amount, 69);
  assert.strictEqual(line(bill, 'discount').sign, '-');
  assert.strictEqual(line(bill, 'totalAfterDiscount').amount, 30);
  assert.strictEqual(line(bill, 'paidAtBooking').amount, 30);
  assert.strictEqual(bill.leftToPay, 0);
  assert.strictEqual(bill.status, 'Nothing more to pay');
  assert.strictEqual(
    bill.note,
    'Your £89.00 offer is applied. £69.00 comes off this bill. £30.00 was already paid at booking (minimum order £20.00 + service fee £10.00), so £20.00 of the offer goes back when the order is completed: £20.00 to your card.'
  );
  assert.deepStrictEqual(bill.offer, { worth: 89, applied: 69 });
}

// No discount: one "Total" line, balance still to pay by card
{
  const ps = buildPaymentSummaryForBooking('card', { ...GBP, laundrySubtotal: 40, serviceFee: 10, minimumOrderPayment: 20, driverTip: 0, discount: 0 });
  const bill = buildInvoiceBill(ps);
  assert.deepStrictEqual(keys(bill), ['laundry', 'serviceFee', 'total', 'paidAtBooking', 'leftToPay']);
  assert.strictEqual(bill.leftToPay, 20);
  assert.strictEqual(bill.status, '£20.00 still to pay');
  assert.strictEqual(bill.note, null);
}

// Discount that fits: no note
{
  const ps = buildPaymentSummaryForBooking('card', { ...GBP, laundrySubtotal: 40, serviceFee: 10, minimumOrderPayment: 20, driverTip: 0, discount: 4 });
  const bill = buildInvoiceBill(ps, { offerWorth: 4, promotionDiscount: 4 });
  assert.strictEqual(line(bill, 'totalAfterDiscount').amount, 46);
  assert.strictEqual(bill.leftToPay, 16);
  assert.strictEqual(bill.note, null);
}

// Cash with a minimum top-up and customer credit inside the discount
{
  const ps = buildPaymentSummaryForBooking('cash', { ...GBP, laundrySubtotal: 15, serviceFee: 10, minimumOrderPayment: 20, driverTip: 0, discount: 8 });
  const bill = buildInvoiceBill(ps, { creditUsed: 3, offerWorth: 5, promotionDiscount: 5 });
  assert.deepStrictEqual(keys(bill), ['laundry', 'minimumTopUp', 'serviceFee', 'totalBeforeDiscount', 'discount', 'credit', 'totalAfterDiscount', 'leftToPay']);
  assert.strictEqual(line(bill, 'minimumTopUp').amount, 5);
  assert.strictEqual(line(bill, 'discount').amount, 5);
  assert.strictEqual(line(bill, 'credit').amount, 3);
  assert.strictEqual(line(bill, 'totalAfterDiscount').amount, 22);
  assert.strictEqual(bill.leftToPay, 22);
}

// Cash offer bigger than the bill
{
  const ps = buildPaymentSummaryForBooking('cash', { ...GBP, laundrySubtotal: 30, serviceFee: 10, minimumOrderPayment: 20, driverTip: 0, discount: 40 });
  const bill = buildInvoiceBill(ps, { offerWorth: 60, promotionDiscount: 40 });
  assert.strictEqual(bill.leftToPay, 0);
  // Cash: nothing was paid before, so the rest of the offer is not kept as credit.
  assert.strictEqual(bill.note, 'This offer was worth £60.00, more than this bill, so the discount is £40.00 and covers what was left to pay. The rest of the offer is not kept as credit.');
  const closed = buildInvoiceBill(ps, { offerWorth: 60, promotionDiscount: 40, closed: true });
  assert.strictEqual(closed.note, 'This offer was worth £60.00, more than this bill, so the discount is £40.00 and covers what was left to pay. The rest of the offer is not kept as credit.');
}

// Card, £10 credit + £20 card at booking, £25 of the offer could not come off:
// the card gets its £20 back first, then £5 goes back to credit.
{
  const ps = buildPaymentSummaryForBooking('card', { ...GBP, laundrySubtotal: 25, serviceFee: 10, minimumOrderPayment: 20, driverTip: 0, discount: 5, creditAtBooking: 10 });
  const bill = buildInvoiceBill(ps, { offerWorth: 30, promotionDiscount: 5 });
  assert.ok(/so £25\.00 of the offer goes back when the order is completed: £20\.00 to your card and £5\.00 to your credit\./.test(bill.note), bill.note);
  // Cancelled: the cancellation decides what goes back.
  const closed = buildInvoiceBill(ps, { offerWorth: 30, promotionDiscount: 5, closed: true });
  assert.ok(!/goes back/.test(closed.note), closed.note);
}

// Order 2316 (live, 23 Dec): card, laundry exactly the £25 minimum, £26.99 paid at booking,
// referral "£20 off" priced at £0 on the bill: the note says it is applied and the £20 goes back.
{
  const ps = buildPaymentSummaryForBooking('card', { ...GBP, laundrySubtotal: 25, serviceFee: 1.99, minimumOrderPayment: 25, driverTip: 0, discount: 0 });
  const bill = buildInvoiceBill(ps, { offerWorth: 20, promotionDiscount: 0 });
  assert.strictEqual(bill.leftToPay, 0);
  assert.strictEqual(
    bill.note,
    'Your £20.00 offer is applied. £26.99 was already paid at booking (minimum order £25.00 + service fee £1.99), so £20.00 of the offer goes back when the order is completed: £20.00 to your card.'
  );
  assert.ok(!/discount is £0\.00/.test(bill.note));
}

// Card laundry below the minimum: the minimum paid at booking is kept, shown as
// the top-up so the bill adds up to what was paid (no note needed).
{
  const ps = buildPaymentSummaryForBooking('card', { ...GBP, laundrySubtotal: 12, serviceFee: 10, minimumOrderPayment: 20, driverTip: 0, discount: 0 });
  const bill = buildInvoiceBill(ps);
  assert.deepStrictEqual(keys(bill), ['laundry', 'minimumTopUp', 'serviceFee', 'total', 'paidAtBooking', 'leftToPay']);
  assert.strictEqual(line(bill, 'minimumTopUp').amount, 8);
  assert.strictEqual(line(bill, 'total').amount, 30);
  assert.strictEqual(line(bill, 'paidAtBooking').amount, 30);
  assert.strictEqual(bill.leftToPay, 0);
  assert.strictEqual(bill.note, null);
}

// Card order just created (no laundry yet): £20 minimum + £10 fee = £30 paid
{
  const ps = buildPaymentSummaryForBooking('card', { ...GBP, laundrySubtotal: 0, serviceFee: 10, minimumOrderPayment: 20, driverTip: 0, discount: 0 });
  const bill = buildInvoiceBill(ps);
  assert.strictEqual(line(bill, 'laundry').amount, 0);
  assert.strictEqual(line(bill, 'minimumTopUp').amount, 20);
  assert.strictEqual(line(bill, 'total').amount, 30);
  assert.strictEqual(bill.leftToPay, 0);
  assert.strictEqual(bill.note, null);
}

// Card with a prepaid tip: the tip is not part of the minimum
{
  const ps = buildPaymentSummaryForBooking('card', { ...GBP, laundrySubtotal: 7, serviceFee: 10, minimumOrderPayment: 20, driverTip: 2, prepaidDriverTip: 2, discount: 0 });
  const bill = buildInvoiceBill(ps);
  assert.strictEqual(line(bill, 'minimumTopUp').amount, 13);
  assert.strictEqual(line(bill, 'total').amount, 32);
  assert.strictEqual(bill.leftToPay, 0);
}

// Card laundry at or above the minimum: no top-up
{
  const ps = buildPaymentSummaryForBooking('card', { ...GBP, laundrySubtotal: 28, serviceFee: 10, minimumOrderPayment: 20, driverTip: 0, discount: 0 });
  const bill = buildInvoiceBill(ps);
  assert.strictEqual(line(bill, 'minimumTopUp'), undefined);
  assert.strictEqual(line(bill, 'total').amount, 38);
  assert.strictEqual(bill.leftToPay, 8);
}

// Cancelled card order: the cancellation decides what is kept, no top-up shown
{
  const ps = buildPaymentSummaryForBooking('card', { ...GBP, laundrySubtotal: 0, serviceFee: 10, minimumOrderPayment: 20, driverTip: 0, discount: 0 });
  const bill = buildInvoiceBill(ps, { closed: true });
  assert.strictEqual(line(bill, 'minimumTopUp'), undefined);
  assert.strictEqual(line(bill, 'total').amount, 10);
}

// Paid invoice balance shows as its own line; worth unknown (old order) → no note
{
  const ps = enrichPaymentSummary(
    buildPaymentSummaryForBooking('card', { ...GBP, laundrySubtotal: 60, serviceFee: 10, minimumOrderPayment: 20, driverTip: 0, discount: 6 }),
    { paymentType: 'card', billingPaymentStatus: 'Paid' }
  );
  const bill = buildInvoiceBill(ps, { offerWorth: null, promotionDiscount: 6 });
  assert.strictEqual(line(bill, 'paidLater').amount, 34);
  assert.strictEqual(line(bill, 'paidLater').label, 'Paid by card');
  assert.strictEqual(bill.leftToPay, 0);
  assert.strictEqual(bill.status, 'Nothing more to pay');
  assert.strictEqual(bill.note, null);
}

// The bill speaks the summary's currency: a EUR zone shows € and EUR, never £/GBP.
{
  const ps = buildPaymentSummaryForBooking('card', {
    currency: 'EUR', currencySymbol: '€', laundrySubtotal: 40, serviceFee: 10, minimumOrderPayment: 20, driverTip: 0, discount: 0,
  });
  const bill = buildInvoiceBill(ps);
  assert.strictEqual(bill.currency, 'EUR');
  assert.strictEqual(bill.currencySymbol, '€');
  assert.strictEqual(bill.status, '€20.00 still to pay');
}

// No currency on the summary: a caller bug, so it throws rather than guessing one.
assert.throws(() => buildInvoiceBill({ currencySymbol: '£' }), /buildInvoiceBill: currency code is required/);
assert.throws(() => buildInvoiceBill({ currency: 'GBP' }), /buildInvoiceBill: currency symbol is required/);
assert.throws(() => buildInvoiceBill(), TypeError);

console.log('invoiceBill.test.js passed');
