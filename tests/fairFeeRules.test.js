'use strict';

/** Who pays when a trip is wasted: the pure rules (no database). */
const assert = require('assert');
const { isCustomersMiss, cancelFeeAfterMissedPickups } = require('../utils/missedPickupFee');
const { activeTrip, tripEndedBy, reschedulePhaseName, isPostPickupRescheduleStatus } = require('../utils/reschedulePhase');
const { tripEndedMessages } = require('../utils/tripEndedNotify');
const { DEFAULT_ATTEMPT_FAIL_REASONS, CONTACT_FIRST_CODES } = require('../services/Agent/attemptFailReasonCatalog');

// Whose fault a failed visit was.
const miss = (over) => ({ attemptType: 'pickup', status: 'failed', feeAmount: 10, feeWaived: false, ...over });
assert.strictEqual(isCustomersMiss(miss()), true);
assert.strictEqual(isCustomersMiss(miss({ feeWaived: true, feeWaiveReason: 'First no-show forgiven' })), true);
assert.strictEqual(isCustomersMiss(miss({ failureChargesFee: false })), false, 'the van broke down');
assert.strictEqual(isCustomersMiss(miss({ feeWaived: true, feeWaiveReason: 'Driver arrived 20 min late' })), false);
assert.strictEqual(isCustomersMiss(miss({ feeWaived: true, feeWaiveReason: 'Marked before the window' })), false);
assert.strictEqual(isCustomersMiss(miss({ attemptType: 'delivery' })), false);
assert.strictEqual(isCustomersMiss(miss({ status: 'superseded' })), false);

// One trip is paid once.
const forgiven = miss({ feeWaived: true, feeWaiveReason: 'First no-show forgiven' });
const charge = (attempts, moved) => cancelFeeAfterMissedPickups(attempts, 10, moved)?.charge ?? null;
assert.strictEqual(charge([], []), null, 'no trip was wasted: the normal rules');
assert.strictEqual(charge([miss()], []), 0);
assert.strictEqual(charge([forgiven], []), 10);
assert.strictEqual(charge([], [{ charge: '5.00' }]), 5);
assert.strictEqual(charge([], [{ charge: '5.00' }, { charge: '5.00' }]), 0);
assert.strictEqual(charge([], [{ charge: '0.00', driverLate: 1 }]), null, 'our driver was late');
assert.strictEqual(charge([miss({ failureChargesFee: false })], []), null);

// Which change ends a trip.
for (const free of [1, 2, 3, 6, 7, 10, 11, 12, 15]) assert.strictEqual(activeTrip(free), null, `status ${free}`);
assert.deepStrictEqual(tripEndedBy(4), { leg: 'pickup', atDoor: false });
assert.strictEqual(tripEndedBy(5, { deliveryOnly: true }), null, 'moving the delivery does not stop the collection');
assert.deepStrictEqual(tripEndedBy(14, { deliveryOnly: true }), { leg: 'delivery', atDoor: true });
assert.deepStrictEqual([3, 4, 5, 11, 13, 14].map((s) => reschedulePhaseName(s, activeTrip(s))),
  ['pickup', 'pickup_trip', 'pickup_door', 'delivery', 'delivery_trip', 'delivery_door']);
assert.deepStrictEqual([4, 5, 6, 14, 16].map(isPostPickupRescheduleStatus), [false, false, true, true, false]);

// Everybody is told what to do and what it cost.
const say = (over) => tripEndedMessages({ orderLabel: 'JDC-1', leg: 'pickup', newSlot: 'Mon 4 Jan, 15:00–16:00', ...over });
assert.match(say({ feeText: '£5.00', charged: true }).customer.body, /on the way, so £5\.00 was charged to your card/);
assert.match(say({ feeText: '£10.00', atDoor: true }).customer.body, /at your door, so £10\.00 will be added to your next payment/);
assert.match(say({ driverLate: true }).customer.body, /driver was late: there is no charge/);
assert.match(say({ leg: 'delivery' }).driver.body, /Do not go there now\..*Take the items back to the shop/);

// A reason that blames the customer for something they may not know needs a call first.
for (const code of CONTACT_FIRST_CODES) {
  assert.ok(DEFAULT_ATTEMPT_FAIL_REASONS.some((r) => r.code === code), code);
}
// The website shows `error` as it is: it must be the sentence, not the code.
const { ConflictError, universalErrorHandler } = require('../middlewares/universalErrorHandler');
const { RESCHEDULE_ON_THE_ROAD_CODE } = require('../utils/tripEndedNotify');
let sent = null;
const res = { headersSent: false, status() { return this; }, json(body) { sent = body; return this; } };
const log = console.error;
console.error = () => {};
universalErrorHandler(new ConflictError('The driver is now on the way', { code: RESCHEDULE_ON_THE_ROAD_CODE }), { originalUrl: '/customer/rescheduleBooking', method: 'POST' }, res, () => {});
console.error = log;
assert.deepStrictEqual([sent.error, sent.code, sent.statusCode], ['The driver is now on the way', 'RESCHEDULE_FEE_CHANGED', 409]);

console.log('fairFeeRules.test.js: all tests passed');
