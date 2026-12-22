'use strict';

const assert = require('assert');
const { classifyStaffHistory: c, staffHistoryMatches: m } = require('../utils/staffHistoryLegs');

const D = 50; // the driver
const O = 51; // someone else

// Pickup still running → Active.
let v = c({ bookingStatusId: 4, driverId: D, deliveryDriverId: O }, D);
assert.strictEqual(v.bucket, 'active');
assert.deepStrictEqual(v.legs, [{ leg: 'pickup', state: 'live', at: null }]);

// Pickup done, shop still processing → Completed for the pickup driver.
v = c({ bookingStatusId: 11, driverId: D, pickupCompletedByUserId: D, pickupCompletedAt: 't1', deliveryDriverId: O }, D);
assert.strictEqual(v.bucket, 'completed');
assert.strictEqual(v.title, 'Pickup completed');
assert.ok(m(v, 'completed') && !m(v, 'active'));

// Old order without a stamp: pickup driver, order past pickup → Completed.
v = c({ bookingStatusId: 9, driverId: D, pickupCompletedByUserId: null }, D);
assert.strictEqual(v.bucket, 'completed');

// Pickup done and delivery also theirs but not ready yet → Completed (nothing to do now).
v = c({ bookingStatusId: 11, driverId: D, pickupCompletedByUserId: D, deliveryDriverId: D }, D);
assert.strictEqual(v.bucket, 'completed');

// Delivery ready / out → Active again.
v = c({ bookingStatusId: 13, driverId: D, pickupCompletedByUserId: D, deliveryDriverId: D }, D);
assert.strictEqual(v.bucket, 'active');
assert.deepStrictEqual(v.legs.map((l) => `${l.leg}:${l.state}`), ['pickup:done', 'delivery:live']);

// Both legs done → Completed.
v = c({ bookingStatusId: 16, driverId: D, pickupCompletedByUserId: D, deliveryDriverId: D, deliveryCompletedByUserId: D, deliveryCompletedAt: 't2' }, D);
assert.strictEqual(v.bucket, 'completed');
assert.strictEqual(v.title, 'Completed');

// Delivery-only driver: done → "Delivery completed", even if the customer later disputes (22).
v = c({ bookingStatusId: 22, driverId: O, deliveryDriverId: D, deliveryCompletedByUserId: D, deliveryCompletedAt: 't' }, D);
assert.strictEqual(v.title, 'Delivery completed');
assert.deepStrictEqual(v.legs, [{ leg: 'delivery', state: 'done', at: 't' }]);

// Delivery failed → Active and in the Delivery failed tab.
v = c({ bookingStatusId: 15, driverId: O, deliveryDriverId: D }, D);
assert.ok(m(v, 'active') && m(v, 'delivery_failed'));

// Pickup failed (reschedule) → Active and in the Pickup failed tab.
v = c({ bookingStatusId: 3, driverId: D, pickupRescheduleRequired: 1 }, D);
assert.ok(m(v, 'active') && m(v, 'pickup_failed'));

// Someone else delivered → not this driver's order.
assert.strictEqual(c({ bookingStatusId: 17, driverId: O, deliveryDriverId: D, deliveryCompletedByUserId: O }, D), null);
// Someone else did the pickup → not this driver's order.
assert.strictEqual(c({ bookingStatusId: 11, driverId: D, pickupCompletedByUserId: O }, D), null);

// Pickup cancelled before it was done → Cancelled.
v = c({ bookingStatusId: 19, driverId: D }, D);
assert.strictEqual(v.bucket, 'cancelled');
// Cancelled after they did the pickup → their part is still Completed.
v = c({ bookingStatusId: 19, driverId: D, pickupCompletedByUserId: D }, D);
assert.strictEqual(v.bucket, 'completed');

// A driver's leg is never "on hold"; the shop's hold doesn't reopen a done pickup.
v = c({ bookingStatusId: 18, driverId: D, pickupCompletedByUserId: D }, D);
assert.strictEqual(v.bucket, 'completed');
assert.strictEqual(m(v, 'on_hold'), false);
assert.ok(m(v, 'all'));

console.log('driverHistoryLegs: ok');
