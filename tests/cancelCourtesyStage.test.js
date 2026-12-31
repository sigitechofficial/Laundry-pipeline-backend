'use strict';

/**
 * The monthly free cancellation ends when the driver sets off. No database rows are needed.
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
const cancel = async (bookingStatusId, { minutes = 60, earlier = 0, over = {} } = {}) => {
  const { cancelBooking } = require('../models');
  cancelBooking.count = async () => earlier;
  const paid = bookingStatusId >= 4 ? 26.99 : 0;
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
  console.log('cancelCourtesyStage.test.js: all assertions passed');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
