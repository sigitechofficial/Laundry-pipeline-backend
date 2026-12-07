'use strict';
const assert = require('assert');
// CI has no config/config.json: these pure checks never touch the database.
const modelsPath = require.resolve('../models');
require.cache[modelsPath] = { id: modelsPath, filename: modelsPath, loaded: true, exports: {} };
const { buildInvoiceBill } = require('../utils/invoiceBill');
const { describeMoneyFlow, describeReason } = require('../services/outstandingFeeService');
require('../utils/currencySymbols').primeCurrencySymbols([{ id: 5, name: 'GBP', symbol: '£' }]);

// Unpaid fees from earlier orders: their own "+" line, inside "Left to pay", outside the order total.
const ps = {
  currency: 'GBP', currencySymbol: '£', paymentType: 'cash',
  orderSummary: { laundrySubtotal: 15, serviceFee: 20, driverTip: 0, discount: 0, totalOrderAmount: 35 },
  paidAtBooking: { totalPaid: 0 }, paidLater: { totalPaid: 0 }, amountDueNow: 43,
  outstandingFees: { total: 8, collected: false, items: [] },
};
let bill = buildInvoiceBill(ps);
const keys = bill.lines.map((l) => l.key);
assert.deepStrictEqual(keys, ['laundry', 'serviceFee', 'total', 'previousUnpaidFees', 'leftToPay']);
assert.strictEqual(bill.lines.find((l) => l.key === 'total').amount, 35);
assert.deepStrictEqual(bill.lines.find((l) => l.key === 'previousUnpaidFees'), { key: 'previousUnpaidFees', label: 'Unpaid fees from earlier orders', amount: 8, sign: '+', strong: false });
assert.strictEqual(bill.leftToPay, 43);

// No fees: no line.
bill = buildInvoiceBill({ ...ps, outstandingFees: undefined, amountDueNow: 35 });
assert.ok(!bill.lines.some((l) => l.key === 'previousUnpaidFees'));

// This order's own missed-delivery fees: a "Customer not available fee" line with the calculation.
bill = buildInvoiceBill({
  ...ps,
  amountDueNow: 63,
  outstandingFees: { total: 28, collected: false, items: [], notAvailable: { label: 'Customer not available fee', total: 20, count: 2, unitAmount: 10 }, earlierTotal: 8 },
});
assert.deepStrictEqual(bill.lines.map((l) => l.key), ['laundry', 'serviceFee', 'total', 'previousUnpaidFees', 'customerNotAvailableFee', 'leftToPay']);
assert.deepStrictEqual(bill.lines.find((l) => l.key === 'customerNotAvailableFee'), { key: 'customerNotAvailableFee', label: 'Customer not available fee (2 × £10.00)', amount: 20, sign: '+', strong: false });
assert.strictEqual(bill.lines.find((l) => l.key === 'previousUnpaidFees').amount, 8);
bill = buildInvoiceBill({
  ...ps,
  amountDueNow: 45,
  outstandingFees: { total: 10, collected: false, items: [], notAvailable: { label: 'Customer not available fee', total: 10, count: 1, unitAmount: 10 }, earlierTotal: 0 },
});
assert.ok(!bill.lines.some((l) => l.key === 'previousUnpaidFees'));
assert.strictEqual(bill.lines.find((l) => l.key === 'customerNotAvailableFee').label, 'Customer not available fee');

// Plain-words money flow for admin.
const base = { amount: 5, currency: 'GBP', sourceShopName: 'Shop A', sourceOrderTrackId: '100', sourceBookingId: 100 };
assert.match(describeMoneyFlow({ ...base, status: 'open' }), /next order.*Shop A/);
assert.match(describeMoneyFlow({ ...base, status: 'collected', collectedVia: 'cash', collectedShopName: 'Shop B', collectedOrderTrackId: '200' }), /Shop B.*owes admin £5.00.*admin owes Shop A/);
assert.match(describeMoneyFlow({ ...base, status: 'collected', collectedVia: 'card', collectedOrderTrackId: '200' }), /by card/);
assert.match(describeMoneyFlow({ ...base, sourceShopName: null, status: 'collected', collectedVia: 'card', collectedOrderTrackId: '200' }), /kept by the platform/);
assert.match(describeReason('no_show', '2176', 'missed collection', new Date('2026-12-04T10:00:00Z')), /order #2176.*4 Dec 2026.*missed collection/);

console.log('outstandingFeeBill.test.js: all assertions passed');
process.exit(0);
