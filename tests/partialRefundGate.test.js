'use strict';

const assert = require('node:assert/strict');
const { partialRefundBlockedReason: why } = require('../utils/partialRefundGate');

for (let id = 1; id <= 24; id += 1) {
  const open = [16, 17, 22, 23].includes(id);
  assert.equal(why({ bookingStatusId: id, paymentStatus: 'Paid' }) === null, open, `status ${id}`);
  assert.ok(why({ bookingStatusId: id, paymentStatus: 'Pending' }), `status ${id} unpaid`);
}
assert.match(why({ bookingStatusId: 11, paymentStatus: 'Paid' }), /after the order is delivered/);
assert.match(why({ bookingStatusId: 17, paymentStatus: 'Pending' }), /still unpaid/);
assert.ok(why());
console.log('partialRefundGate tests passed');
