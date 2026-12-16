'use strict';

/** utils/liveTrackingAdmin.js: admin reads the driver's position through the backend, zone-scoped. */

const assert = require('assert');
const path = require('path');

function inject(rel, exports) {
  const p = require.resolve(path.join('..', rel));
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
}

const NOW = Date.now();
const bookings = [
  { id: 1, orderTrackId: 'A1', zoneId: 7, bookingStatusId: 4, driverId: 50, deliveryDriverId: null, pickupAddresId: 1 },
  { id: 2, orderTrackId: 'A2', zoneId: 8, bookingStatusId: 13, driverId: 50, deliveryDriverId: 51, dropOffAddressId: 2 },
  { id: 3, orderTrackId: 'A3', zoneId: 7, bookingStatusId: 3, driverId: 50, deliveryDriverId: null, pickupAddresId: 1 },
  { id: 4, orderTrackId: 'A4', zoneId: 7, bookingStatusId: 6, driverId: 50, deliveryDriverId: null },
];
const matches = (row, where) => Object.entries(where || {}).every(([k, v]) => {
  if (v && v[Object.getOwnPropertySymbols(v)[0]]) return v[Object.getOwnPropertySymbols(v)[0]].includes(row[k]);
  return row[k] === v;
});
inject('models', {
  booking: {
    findByPk: async (id) => bookings.find((b) => b.id === id) || null,
    findAll: async ({ where, limit }) => bookings.filter((b) => matches(b, where)).slice(0, limit),
  },
  users: {
    findAll: async () => [{ id: 50, firstName: 'Ali', lastName: 'Khan', phoneNum: '7000', countryCode: '+44' }, { id: 51, firstName: 'Sam', lastName: '' }],
    findByPk: async (id) => ({ 50: { id: 50, phoneNum: '7000', countryCode: '+44' }, 51: { id: 51, phoneNum: null, countryCode: null } }[id] || null),
  },
});

// Two projects; the newer fix wins. Booking 3 has no tracking node yet.
const rtdb = {
  p1: { 1: { meta: { active: true }, location: { lat: 1, lng: 1, updatedAt: NOW - 600000 }, route: { x: 1 } }, 2: { location: { lat: 'bad', lng: 2, updatedAt: NOW } } },
  p2: { 1: { meta: { active: true }, location: { lat: 51.5, lng: -0.1, updatedAt: NOW - 5000, heading: 90 }, route: { x: 2 } } },
};
const node = (obj) => ({ once: async () => ({ val: () => (obj === undefined ? null : obj) }) });
inject('utils/firebaseProjects', { readyProjects: () => [{ projectId: 'p1' }, { projectId: 'p2' }] });
inject('utils/rtdbAccess', {
  guarded: async (projectId, label, fn) => fn({
    ref: (p) => {
      const id = Number(p.split('/')[1]);
      const n = (rtdb[projectId] || {})[id] || {};
      return { child: (c) => node(n[c]) };
    },
  }),
});
inject('utils/liveTrackingRtdb', {
  LIVE_TRACKING_ROOT: 'liveTracking',
  PRE_TRIP_STATUS_PICKUP: 3, ACTIVE_STATUS_PICKUP: 4, PRE_TRIP_STATUS_DELIVERY: 12, ACTIVE_STATUS_DELIVERY: 13,
  isDeliveryTrackableStatus: (s) => [12, 13].includes(Number(s)),
  isLiveTrackableStatus: (s) => [3, 4, 12, 13].includes(Number(s)),
  legForStatus: (s) => ([12, 13].includes(Number(s)) ? 'delivery' : 'pickup'),
  loadDestination: async (row, leg) => ({ lat: 10, lng: 20, addressLabel: leg }),
  loadAgentDisplay: async (id) => ({ name: `driver ${id}`, phoneMasked: '***1234' }),
});

const { getBookingTracking, listActiveTracking } = require('../utils/liveTrackingAdmin');

(async () => {
  // Newest fix across projects, route included, status text, started flag.
  let r = await getBookingTracking(1);
  assert.equal(r.enabled, true);
  assert.equal(r.location.lat, 51.5);
  assert.equal(r.location.heading, 90);
  assert.equal(r.location.stale, false);
  assert.deepEqual(r.route, { x: 2 });
  assert.equal(r.started, true);
  assert.equal(r.leg, 'pickup');
  assert.equal(r.driver.id, 50);
  assert.equal(r.driver.phoneNum, '7000');
  assert.equal(r.driver.countryCode, '+44');

  // Delivery leg uses the delivery driver; an unusable fix is dropped, not shown at 0,0.
  r = await getBookingTracking(2);
  assert.equal(r.leg, 'delivery');
  assert.equal(r.driver.id, 51);
  assert.equal(r.location, null);

  // Assigned but not started: destination and driver, no position.
  r = await getBookingTracking(3);
  assert.equal(r.started, false);
  assert.equal(r.location, null);
  assert.equal(r.destination.lat, 10);

  // Not on the road any more.
  r = await getBookingTracking(4);
  assert.deepEqual(r, { bookingId: 4, orderTrackId: 'A4', bookingStatusId: 6, enabled: false });

  // Zone staff cannot see another zone's booking; unknown booking.
  assert.equal(await getBookingTracking(2, { zoneId: 7 }), null);
  assert.ok(await getBookingTracking(1, { zoneId: 7 }));
  assert.equal(await getBookingTracking(99), null);

  // List: only trackable statuses, zone filter, no route in the list.
  let list = await listActiveTracking();
  assert.deepEqual(list.items.map((i) => i.bookingId).sort(), [1, 2, 3]);
  assert.equal(list.items.find((i) => i.bookingId === 1).route, undefined);
  assert.equal(list.items.find((i) => i.bookingId === 2).driver.name, 'Sam');
  assert.equal(list.items.find((i) => i.bookingId === 1).driver.phoneNum, '7000');
  list = await listActiveTracking({ zoneId: 7 });
  assert.deepEqual(list.items.map((i) => i.bookingId).sort(), [1, 3]);

  console.log('liveTrackingAdmin.test.js: all assertions passed');
})().catch((e) => { console.error(e); process.exit(1); });
