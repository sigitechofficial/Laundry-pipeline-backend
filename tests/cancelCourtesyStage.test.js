'use strict';

/**
 * The monthly free cancellation ends when the driver sets off, also after a missed collection. No database rows are needed.
 *   npm run test:cancel-courtesy
 */
const assert = require('assert');

process.env.STRIPE_SECRET_KEY ||= 'not-a-key'; // the Stripe client wants one to load; nothing is sent

// Stand-ins for the tables: this runs without a database or its config (as in the deploy checks).
const tables = {};
const table = () => ({ findOne: async () => null, findByPk: async () => null, findAll: async () => [], count: async () => 0 });
const modelsFile = require.resolve('../models');
require.cache[modelsFile] = {
  id: modelsFile, filename: modelsFile, loaded: true,
  exports: new Proxy(tables, { get: (t, name) => (t[name] ||= table()) }),
};

const service = require('../services/Customer/cancelBookingService');

const config = {
  prePickupFreeChargeWindowMinutes: 120, prePickupFirstCancellationLeniency: true, prePickupAbsoluteAmount: 5, prePickupPercentage: 0,
  allowCancelUnprocessed: true, unprocessedAbsoluteAmount: 10, unprocessedOrderValuePercentage: 0,
  customerLeniencyEnabled: true, courtesyWindowDays: 30, courtesyCount: 1, courtesyCapAmount: 0,
  prePickupAbsoluteCurrency: 'GBP', unprocessedAbsoluteCurrency: 'GBP',
};
const slotIn = (minutes) => {
  const at = new Date(Date.now() + minutes * 60e3).toISOString();
  return { collectionDate: at.slice(0, 10), collectionTimeFrom: at.slice(11, 19), operationalTimeZone: 'Etc/UTC' };
};
/** earlier = the customer's cancelled orders in the last 30 days. */
const cancel = async (bookingStatusId, { minutes = 60, earlier = 0, over = {}, missed = [], moved = [], captured = bookingStatusId >= 4 } = {}) => {
  const { cancelBooking, bookingAttempt, bookingReschedule } = require('../models');
  bookingAttempt.findAll = async () => missed;
  bookingReschedule.findAll = async () => moved;
  cancelBooking.count = async () => earlier;
  const paid = captured ? 26.99 : 0;
  const r = await service.calculateCancellationCharge(
    { id: 1, bookingStatusId, zoneId: 1, ...slotIn(minutes) }, { cancellationConfig: { ...config, ...over } }, 2, paid, 26.99
  );
  return [r.cancellationCharge, r.refundAmount];
};

(async () => {
  for (const s of [1, 2, 3]) {
    assert.deepEqual(await cancel(s, { minutes: 300, earlier: 5 }), [0, 0], `${s}: more than 2 hours before`);
    assert.deepEqual(await cancel(s), [0, 0], `${s}: late, but the first this month`);
    assert.deepEqual(await cancel(s, { over: { prePickupFirstCancellationLeniency: false } }), [0, 0], `${s}: courtesy alone`);
    assert.deepEqual(await cancel(s, { earlier: 1 }), [5, 0], `${s}: late, second this month`);
  }
  for (const s of [4, 5, 6, 7, 8, 9]) {
    for (const earlier of [0, 1]) {
      assert.deepEqual(await cancel(s, { earlier }), [10, 16.99], `${s}: the driver has set off (${earlier} earlier)`);
    }
  }
  assert.deepEqual(await cancel(4, { over: { courtesyCapAmount: 3 } }), [10, 16.99], 'a cap does not lower it either');
  await assert.rejects(cancel(4, { over: { allowCancelUnprocessed: false } }), /not allowed/);

  const noShowCode = require('fs').readFileSync(require.resolve('../services/Agent/noShowEnforcementService'), 'utf8');
  for (const text of ['`Driver arrived ${', "'Marked before the booked window"]) assert.ok(noShowCode.includes(text), `utils/missedPickupFee.js reads "${text}"`);

  // The driver came, the customer was not there, the order waits for collection again (status 3).
  const miss = (over = {}) => ({ attemptType: 'pickup', status: 'failed', feeAmount: '0.00', feeWaived: 1, feeWaiveReason: null, failureChargesFee: 1, ...over });
  const forgiven = miss({ feeWaiveReason: 'Auto-forgive (1/1)' });
  const paid = (feeAmount) => miss({ feeWaived: 0, feeAmount });
  const after = (missed, opts = {}) => cancel(3, { minutes: 3000, captured: true, missed, ...opts });
  assert.deepEqual(await after([forgiven]), [10, 16.99], 'free no-show, then cancel: the trip is paid now');
  assert.deepEqual(await after([miss({ feeWaived: 0 })]), [10, 16.99], 'no no-show policy in the zone');
  assert.deepEqual(await after([paid('10.00')]), [0, 26.99], 'no-show fee taken: not charged again');
  assert.deepEqual(await after([paid('10.00')], { minutes: 60, earlier: 3 }), [0, 26.99], 'nor by the late-cancel fee');
  assert.deepEqual(await after([paid('4.00')]), [6, 20.99], 'a smaller no-show fee counts towards it');
  assert.deepEqual(await after([paid('20.00')]), [0, 26.99], 'a bigger one is not given back');
  assert.deepEqual(await after([forgiven, paid('10.00')]), [0, 26.99], 'two misses, one paid');
  assert.deepEqual(await after([miss({ feeWaiveReason: 'Driver arrived 20m after the scheduled window' })]), [0, 26.99], 'the driver was late');
  assert.deepEqual(await after([miss({ feeWaiveReason: 'Marked before the booked window started' })]), [0, 26.99], 'the driver was too early');
  assert.deepEqual(await after([miss({ feeWaiveReason: 'No fee for reason: Vehicle problem', failureChargesFee: 0 })]), [0, 26.99], 'a reason that never costs the customer');
  assert.deepEqual(await after([forgiven], { over: { unprocessedAbsoluteAmount: 0 } }), [0, 26.99], 'a zone without that fee');
  assert.deepEqual(await after([forgiven], { over: { allowCancelUnprocessed: false } }), [10, 16.99], 'still allowed before collection');

  // The customer moved the time while the driver was out (booking_reschedules).
  const movedTrip = (charge, driverLate = 0) => ({ charge, driverLate });
  assert.deepEqual(await after([], { moved: [movedTrip('5.00')] }), [5, 21.99], 'reschedule fee taken: the rest of the fee');
  assert.deepEqual(await after([], { moved: [movedTrip('10.00')] }), [0, 26.99], 'moved at the door for the whole fee');
  assert.deepEqual(await after([], { moved: [movedTrip('0.00', 1)] }), [0, 26.99], 'the driver was late');
  assert.deepEqual(await after([forgiven], { moved: [movedTrip('5.00')] }), [5, 21.99], 'both kinds of trip');
  console.log('cancelCourtesyStage.test.js: all assertions passed');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
