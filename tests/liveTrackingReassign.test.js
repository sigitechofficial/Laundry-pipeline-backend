'use strict';

/**
 * A pickup that failed, or an order an admin moved to another shop or driver, must stop
 * showing the driver who was on the way. A driver's other trips are not touched.
 */

const assert = require('assert');
const path = require('path');

const root = path.join(__dirname, '..');
function stub(rel, exports) {
  const file = require.resolve(path.join(root, rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}

let store = {};
const get = (p) => p.split('/').reduce((o, k) => (o == null ? null : o[k] ?? null), store);
function put(p, v) {
  const keys = p.split('/');
  const last = keys.pop();
  let o = store;
  for (const k of keys) o = o[k] ??= {};
  if (v === null) delete o[last];
  else o[last] = v;
}
const refAt = (p) => ({
  child: (c) => refAt(`${p}/${c}`),
  async once() { const v = get(p); return { val: () => v, exists: () => v !== null }; },
  async set(v) { put(p, v); },
  async update(v) { Object.keys(v).forEach((k) => put(`${p}/${k}`, v[k])); },
});

stub('models', {
  addressDb: { findOne: async () => ({ lat: '51.5', lng: '-0.2' }) },
  users: { findByPk: async (id) => ({ firstName: 'Driver', lastName: String(id) }) },
  booking: {},
});
stub('utils/firebaseProjects', { readyProjects: () => [{ projectId: 'p' }], getProject: () => ({}) });
stub('utils/rtdbAccess', { withTimeout: (p) => p, guarded: async (_id, _what, fn) => fn({ ref: refAt }) });
stub('utils/liveTrackingBridge', { ensureBridge: () => ({ active: false }), stopBridge: () => false });

const { syncLiveTrackingForBookingStatus: sync, reassignLiveTrackingAgent } = require('../utils/liveTrackingRtdb');
const row = (id, driverId = 192) => ({ id, customerId: 2, driverId, pickupAddresId: 1 });
async function onTheWay(id) {
  await sync(id, 4, { bookingRow: row(id) });
  put(`liveTracking/${id}/location`, { lat: 51, lng: 0, updatedAt: 1 });
  put(`liveTracking/${id}/route`, { encodedPolyline: 'abc' });
}

(async () => {
  const log = console.log;
  console.log = () => {};

  await onTheWay(1);
  await onTheWay(2);
  await sync(1, 3, { reason: 'pickup_failed_reschedule' });
  assert.strictEqual(get('liveTracking/1/meta/active'), false, 'failed pickup closes the map');
  assert.strictEqual(get('liveTracking/1/meta/closeReason'), 'pickup_failed_reschedule');
  assert.strictEqual(get('liveTracking/1/location'), null);
  assert.strictEqual(get('liveTracking/1/route'), null);
  assert.strictEqual(get('liveTracking/2/meta/active'), true, 'the other trip goes on');
  assert.ok(get('liveTracking/2/location'));

  // The next attempt opens it again, for whoever drives then.
  await sync(1, 4, { bookingRow: row(1, 463) });
  assert.strictEqual(get('liveTracking/1/meta/active'), true);
  assert.strictEqual(get('liveTracking/1/meta/agentId'), 463);
  assert.strictEqual(get('liveTracking/1/location'), null, 'nothing of the first driver left');

  // Arrived keeps the last position (readable for the 5 minute grace).
  await sync(2, 5, { reason: 'pickup_arrived' });
  assert.strictEqual(get('liveTracking/2/meta/active'), false);
  assert.ok(get('liveTracking/2/location'));

  // Another driver mid-trip: stays open, without the first one's position.
  await onTheWay(3);
  await reassignLiveTrackingAgent(3, 463);
  assert.strictEqual(get('liveTracking/3/meta/active'), true);
  assert.strictEqual(get('liveTracking/3/meta/agentId'), 463);
  assert.strictEqual(get('liveTracking/3/location'), null);

  // First assignment of an order nobody tracked: nothing to close, nothing created.
  assert.strictEqual((await sync(9, 3)).reason, 'NO_SESSION');
  assert.strictEqual(get('liveTracking/9'), null);

  console.log = log;
  console.log('liveTrackingReassign: OK');
})().catch((err) => { console.error(err); process.exit(1); });
