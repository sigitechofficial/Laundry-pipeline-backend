'use strict';

const assert = require('assert');
const { historyOrderFigures: f } = require('./historyOrderFigures');

// Order 2343: laundry 37.50 + service fee 1.99; the driver counted 1 bag.
const order = { bookingStatusId: 17, invoiceStatus: 'finalized', subTotal: 39.49, totalBags: 0, billingDetail: { total: '39.49', categoryCharge: '37.50', serviceCharge: '1.99' } };
assert.deepStrictEqual(f(order, 1), { subTotal: 37.5, totalBags: 1 });
assert.deepStrictEqual(f({ ...order, totalBags: 3 }, 1), { subTotal: 37.5 }, 'the booked count stays');
assert.deepStrictEqual(f({ ...order, billingDetail: null, subTotal: 0 }), {}, 'hidden from a driver stays hidden');
assert.deepStrictEqual(f({ ...order, billingDetail: { ...order.billingDetail, categoryCharge: null } }), {}, 'no laundry on record');
// Order 2363: cancelled before any item was added.
assert.deepStrictEqual(
  f({ bookingStatusId: 19, invoiceStatus: null, subTotal: 26.99, totalBags: 2, billingDetail: { total: '26.99', categoryCharge: '25.00' } }),
  { subTotal: 0, billingDetail: { total: '0.00', categoryCharge: '25.00' } }
);
assert.deepStrictEqual(f({ ...order, bookingStatusId: 19 }), { subTotal: 37.5 }, 'cancelled after the invoice keeps it');
console.log('historyOrderFigures.test.js passed');
