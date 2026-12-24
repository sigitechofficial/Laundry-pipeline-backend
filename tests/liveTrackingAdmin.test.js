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
  // Same driver, also set off to, but the driver is heading to booking 1 first.
  { id: 5, orderTrackId: 'A5', zoneId: 7, bookingStatusId: 4, driverId: 50, deliveryDriverId: null, pickupAddresId: 3 },
  // Watching customer: their node holds a copy of the driver's position from booking 1.
  { id: 6, orderTrackId: 'A6', zoneId: 9, bookingStatusId: 4, driverId: 52, deliveryDriverId: null, pickupAddresId: 4 },
];
const { Op } = require('sequelize');
const matches = (row, where) => Object.entries(where || {}).every(([k, v]) => {
  if (v && typeof v === 'object' && v[Op.in]) return v[Op.in].includes(row[k]);
  if (v && typeof v === 'object' && Object.prototype.hasOwnProperty.call(v, Op.ne)) return row[k] !== v[Op.ne];
  return row[k] === v;
}) && (!where || !where[Op.or] || where[Op.or].some((w) => matches(row, w)));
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
  p2: {
    1: { meta: { active: true }, location: { lat: 51.5, lng: -0.1, updatedAt: NOW - 5000, heading: 90 }, route: { x: 2 } },
    5: { meta: { active: true, queue: { state: 'waiting', stopsBefore: 1, window: '11:10 to 11:40', late: false, seesDriver: false } } },
    6: { meta: { active: true, queue: { state: 'waiting', stopsBefore: 1, seesDriver: true } }, location: { lat: 52, lng: -1, updatedAt: NOW - 1000, via: 77 } },
  },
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

  // Another stop first: the order's own node has no position, the driver's newest one from
  // their other trip is shown and says where it came from; the customer's round words too.
  r = await getBookingTracking(5);
  assert.equal(r.started, true);
  assert.equal(r.location.lat, 51.5, 'position from booking 1');
  assert.equal(r.location.viaBookingId, 1);
  assert.equal(r.location.viaOrderTrackId, 'A1');
  assert.deepEqual(r.round, { state: 'waiting', stopsBefore: 1, window: '11:10 to 11:40', late: false, seesDriver: false });
  assert.equal(r.route, null, 'never the road to the other address');
  // A copy written by the server into a watching customer's node is marked too.
  r = await getBookingTracking(6);
  assert.equal(r.location.lat, 52);
  assert.equal(r.location.viaBookingId, 77);
  assert.equal(r.round.seesDriver, true);
  // The current stop has no round words of its own here, and no "via".
  r = await getBookingTracking(1);
  assert.equal(r.round, null);
  assert.equal(r.location.viaBookingId, undefined);
  // Delivery driver with nothing else under way: still nothing (no made-up position).
  r = await getBookingTracking(2);
  assert.equal(r.location, null);

  // Not on the road any more.
  r = await getBookingTracking(4);
  assert.deepEqual(r, { bookingId: 4, orderTrackId: 'A4', bookingStatusId: 6, enabled: false });

  // Zone staff cannot see another zone's booking; unknown booking.
  assert.equal(await getBookingTracking(2, { zoneId: 7 }), null);
  assert.ok(await getBookingTracking(1, { zoneId: 7 }));
  assert.equal(await getBookingTracking(99), null);

  // List: only trackable statuses, zone filter, no route in the list.
  let list = await listActiveTracking();
  assert.deepEqual(list.items.map((i) => i.bookingId).sort(), [1, 2, 3, 5, 6]);
  assert.equal(list.items.find((i) => i.bookingId === 5).location.viaBookingId, 1, 'list: same fallback');
  assert.equal(list.items.find((i) => i.bookingId === 3).location, null, 'not started: no fallback');
  assert.equal(list.items.find((i) => i.bookingId === 1).location.viaBookingId, undefined);
  assert.equal(list.items.find((i) => i.bookingId === 1).route, undefined);
  assert.equal(list.items.find((i) => i.bookingId === 2).driver.name, 'Sam');
  assert.equal(list.items.find((i) => i.bookingId === 1).driver.phoneNum, '7000');
  list = await listActiveTracking({ zoneId: 7 });
  assert.deepEqual(list.items.map((i) => i.bookingId).sort(), [1, 3, 5]);

  console.log('liveTrackingAdmin.test.js: all assertions passed');
})().catch((e) => { console.error(e); process.exit(1); });
