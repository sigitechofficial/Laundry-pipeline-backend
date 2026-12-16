'use strict';

/** Order details on support tickets: what the customer may see, and how parts are worded. */

const assert = require('assert');

require('./stubSequelizeModels').install();

const details = require('../services/support/supportOrderDetails');

// Compensation as the customer sees it: never who paid, staff names or staff notes.
{
  const coupon = details.customerCompensationJson({
    id: 4,
    kind: 'coupon',
    amount: null,
    currency: 'GBP',
    couponCode: 'SORRY-ABC234',
    payer: 'shop',
    shopShare: 5,
    note: 'Shop admitted it',
    adminName: 'Sam',
    detailsJson: { coupon: { discountType: 'percent', value: 10, minOrder: 20, expiresOn: '2027-01-31' } },
    createdAt: '2026-12-16T10:00:00.000Z',
  });
  assert.deepStrictEqual(coupon, {
    id: 4,
    kind: 'coupon',
    label: 'Coupon',
    amount: null,
    currency: 'GBP',
    couponCode: 'SORRY-ABC234',
    percentOff: 10,
    minOrder: 20,
    validUntil: '2027-01-31',
    givenAt: '2026-12-16T10:00:00.000Z',
  });
  const refund = details.customerCompensationJson({ id: 5, kind: 'refund_card', amount: '12.50', currency: 'GBP', couponCode: null, detailsJson: {} });
  assert.strictEqual(refund.amount, 12.5);
  assert.strictEqual(refund.label, 'Refund to card');
  assert.strictEqual(refund.percentOff, null);
}

// Address on one line, each part once
assert.strictEqual(
  details.addressLine({ streetAddress: '223 Golders Green Road, London, NW11 9ES', district: 'London', province: 'London', postalcode: 'NW11 9ES' }),
  '223 Golders Green Road, London, NW11 9ES'
);
assert.strictEqual(details.addressLine({ apartmentNumber: 'Flat 2', streetAddress: '1 High St', postalcode: 'N1 1AA' }), 'Flat 2, 1 High St, N1 1AA');
assert.strictEqual(details.addressLine({}), null);
assert.strictEqual(details.addressLine(null), null);

// On-hold answers (MariaDB gives 0/1)
assert.strictEqual(details.holdAnswer({ responseConformation: 0, customerResponse: 0 }), 'Waiting for the customer');
assert.strictEqual(details.holdAnswer({ responseConformation: 1, customerResponse: 1 }), 'Customer said: clean it');
assert.strictEqual(details.holdAnswer({ responseConformation: true, customerResponse: false }), "Customer said: don't clean it");

console.log('supportOrderDetails tests passed');
process.exit(0);
