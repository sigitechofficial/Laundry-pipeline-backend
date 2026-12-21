'use strict';

const assert = require('assert');
const { pendingLegs, doneLegs } = require('../services/Admin/shopEmployeeOverviewService');

const E = 39;

// Pickup still running (status up to 7) for the pickup driver.
assert.deepStrictEqual(pendingLegs({ bookingStatusId: 3, driverId: E }, E), ['pickup']);
assert.deepStrictEqual(pendingLegs({ bookingStatusId: 7, driverId: E }, E), ['pickup']);
// Pickup over (in the shop) → nothing for the pickup-only driver.
assert.deepStrictEqual(pendingLegs({ bookingStatusId: 11, driverId: E, deliveryDriverId: 40 }, E), []);
// Delivery assigned ahead and not done yet.
assert.deepStrictEqual(pendingLegs({ bookingStatusId: 11, driverId: 40, deliveryDriverId: E }, E), ['delivery']);
assert.deepStrictEqual(pendingLegs({ bookingStatusId: 13, deliveryDriverId: E }, E), ['delivery']);
// Both legs on the same driver.
assert.deepStrictEqual(pendingLegs({ bookingStatusId: 4, driverId: E, deliveryDriverId: E }, E), ['pickup', 'delivery']);
// Finished or cancelled orders → nothing.
for (const s of [16, 17, 19, 21, 23]) {
    assert.deepStrictEqual(pendingLegs({ bookingStatusId: s, driverId: E, deliveryDriverId: E }, E), []);
}
// Delivery done stamp wins.
assert.deepStrictEqual(
    pendingLegs({ bookingStatusId: 22, deliveryDriverId: E, deliveryCompletedAt: '2026-12-01' }, E),
    []
);

// Done legs from completion stamps.
assert.deepStrictEqual(
    doneLegs({ bookingStatusId: 17, pickupCompletedByUserId: E, pickupCompletedAt: 'a', deliveryCompletedByUserId: 40 }, E),
    [{ leg: 'pickup', at: 'a' }]
);
// Someone else finished the pickup although this driver was on it.
assert.deepStrictEqual(doneLegs({ bookingStatusId: 11, driverId: E, pickupCompletedByUserId: 40 }, E), []);
// Older orders without stamps fall back to the assigned driver.
assert.deepStrictEqual(
    doneLegs({ bookingStatusId: 17, driverId: E, deliveryDriverId: E }, E).map((l) => l.leg),
    ['pickup', 'delivery']
);
// Cancelled before pickup → no pickup counted.
assert.deepStrictEqual(doneLegs({ bookingStatusId: 19, driverId: E }, E), []);
// Pickup done but delivery not yet → only pickup.
assert.deepStrictEqual(doneLegs({ bookingStatusId: 13, driverId: E, deliveryDriverId: E }, E).map((l) => l.leg), ['pickup']);

console.log('shopEmployeeOverview.test.js: all passed');
