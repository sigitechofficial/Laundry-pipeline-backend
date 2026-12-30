'use strict';

const assert = require('assert');
const { isRepricedRefund, repricedRefundSql, refundJoinSql, billGrossSql } = require('../utils/refundKinds');
const { buildInvoiceBill } = require('../utils/invoiceBill');

// Refund kinds by idempotency key (retries keep the prefix).
assert.strictEqual(isRepricedRefund({ idempotencyKey: 'onhold-removal-2253-11-12' }), true);
assert.strictEqual(isRepricedRefund({ idempotencyKey: 'onhold-removal-2253-11-retry4-1' }), true);
assert.strictEqual(isRepricedRefund({ idempotencyKey: 'reprice-2253-8000-3000' }), true);
assert.strictEqual(isRepricedRefund({ idempotencyKey: 'admin-refund-2253-1-abc' }), false);
assert.strictEqual(isRepricedRefund({ idempotencyKey: null }), false);
assert.strictEqual(isRepricedRefund(null), false);
assert.ok(repricedRefundSql('br').includes("br.idempotencyKey LIKE 'onhold-removal-%'"));
assert.ok(refundJoinSql('booking_refunds').includes('AS repricedRefunded'));
assert.ok(billGrossSql().includes('rf.repricedRefunded'));

// Order 2253 shape: laundry £10 after 3 pieces came off, £20 minimum kept, £10 fee, £30 paid.
const bill = buildInvoiceBill({
  currency: 'GBP',
  currencySymbol: '£',
  paymentType: 'card',
  orderSummary: { laundrySubtotal: 10, serviceFee: 10, driverTip: 0, discount: 0, minimumAdjustment: 0, totalOrderAmount: 20 },
  paidAtBooking: { totalPaid: 30, minimumOrderPayment: 20 },
  amountDueNow: 0,
});
assert.deepStrictEqual(bill.totals, { minimumTopUp: 10, keptMinimum: 10, beforeDiscount: 30, afterDiscount: 30 });
assert.strictEqual(bill.lines.find((l) => l.key === 'total').amount, 30);

// Laundry above the minimum: no top-up.
const big = buildInvoiceBill({
  currency: 'GBP',
  currencySymbol: '£',
  paymentType: 'card',
  orderSummary: { laundrySubtotal: 35, serviceFee: 10, discount: 0, minimumAdjustment: 0, totalOrderAmount: 45 },
  paidAtBooking: { totalPaid: 30, minimumOrderPayment: 20 },
  amountDueNow: 15,
});
assert.deepStrictEqual(big.totals, { minimumTopUp: 0, keptMinimum: 0, beforeDiscount: 45, afterDiscount: 45 });

// Per-order report line: on-hold removal refund is not taken off again (order 2253 shape,
// as a 3rd ramp order: shop keeps 100% of the £10 laundry).
const { sumRefundsByBooking } = require('../utils/refundKinds');
const { presentShopOrderFinance } = require('../utils/shopOrderFinance');
const split = sumRefundsByBooking([
  { bookingId: 7, amount: '50.00', idempotencyKey: 'onhold-removal-7-1-2-3' },
]).get(7);
assert.deepStrictEqual(split, { refunded: 0, repricedRefunded: 50, platformRefunded: 0 });
const plain = {
  orderAmount: 20,
  paymentType: 'card',
  revenueRampStep: 3,
  billingDetail: { total: 0, upfrontAmount: 20, categoryCharge: 10, serviceCharge: 10, discount: 0, zoneAdminCommission: 0, agentEarning: 10 },
};
const line = presentShopOrderFinance(plain, split);
assert.strictEqual(line.gross, 30); // £20 bill + £10 kept minimum = what the customer paid
assert.strictEqual(line.minimumTopUp, 10);
assert.strictEqual(line.shopNet, 10);
assert.strictEqual(line.platformTake, 20); // fee £10 + kept minimum £10
assert.strictEqual(line.revenueRampStep, 3);
assert.strictEqual(line.isFullyRefunded, false);
// Old behaviour (all refunds taken off): order vanished.
assert.strictEqual(presentShopOrderFinance(plain, 50).isFullyRefunded, true);
// Order 2253 itself (1st ramp order: laundry 100% admin).
const o2253 = presentShopOrderFinance(
  { ...plain, revenueRampStep: 1, billingDetail: { ...plain.billingDetail, zoneAdminCommission: 10, agentEarning: 0 } },
  split
);
assert.deepStrictEqual(
  [o2253.gross, o2253.shopNet, o2253.platformTake, o2253.revenueRampStep],
  [30, 0, 30, 1]
);
// An admin refund on top is still taken off.
const both = sumRefundsByBooking([
  { bookingId: 7, amount: 50, idempotencyKey: 'onhold-removal-7-1' },
  { bookingId: 7, amount: 5, idempotencyKey: 'admin-refund-7-1-x' },
]).get(7);
assert.strictEqual(presentShopOrderFinance(plain, both).gross, 25);
// Cash: nothing kept on top (the minimum is already billed).
assert.strictEqual(
  presentShopOrderFinance({ ...plain, paymentType: 'cash' }, split).minimumTopUp,
  0
);
// Laundry above the minimum: nothing kept.
const { keptMinimumTopUp, keptMinimumSql } = require('../utils/keptMinimum');
assert.strictEqual(keptMinimumTopUp({ paymentType: 'card', upfrontAmount: 20, laundry: 35 }), 0);
assert.strictEqual(keptMinimumTopUp({ paymentType: 'card', upfrontAmount: 20, laundry: 7.5 }), 12.5);
assert.ok(keptMinimumSql().includes('bd.upfrontAmount'));

console.log('refundKinds tests passed');

// Shop app order list total for paid orders.
{
  const { paidOrderTotal } = require('../utils/keptMinimum');
  const base = { paymentStatus: 'Paid', paymentType: 'card', upfrontAmount: 20, categoryCharge: 10, serviceCharge: 10 };
  // 2253: £0 stored after the on-hold refund, order value £20, kept minimum £10.
  assert.strictEqual(paidOrderTotal({ ...base, total: '0.00', orderAmount: 20, repriced: true }), 30);
  // Small card order, nothing returned: £20 stored + £10 kept.
  assert.strictEqual(paidOrderTotal({ ...base, total: '20.00', orderAmount: 20 }), 30);
  // Normal order above the minimum: unchanged.
  assert.strictEqual(paidOrderTotal({ ...base, categoryCharge: 35, total: '45.00', orderAmount: 45 }), 45);
  // Not paid yet: leave the stored total alone.
  assert.strictEqual(paidOrderTotal({ ...base, paymentStatus: 'Pending', total: '5.00', orderAmount: 20 }), null);
  // Cash: nothing kept on top.
  assert.strictEqual(paidOrderTotal({ ...base, paymentType: 'cash', total: '20.00', orderAmount: 20 }), 20);
  console.log('paidOrderTotal tests passed');
}
