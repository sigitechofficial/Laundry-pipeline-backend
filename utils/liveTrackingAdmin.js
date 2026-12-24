'use strict';

/**
 * Admin view of live tracking: read-only. The admin panel never gets a Firebase token and
 * never writes to RTDB; the backend reads the driver's position and hands it over.
 *
 * Booking statuses with a driver on the road or about to be: 3 (assigned, pickup not started),
 * 4 (on the way to collect), 12 (assigned, delivery not started), 13 (out for delivery).
 */

const { Op } = require('sequelize');
const { booking, users } = require('../models');
const firebaseProjects = require('./firebaseProjects');
const rtdbAccess = require('./rtdbAccess');
const {
  LIVE_TRACKING_ROOT,
  PRE_TRIP_STATUS_PICKUP,
  ACTIVE_STATUS_PICKUP,
  PRE_TRIP_STATUS_DELIVERY,
  ACTIVE_STATUS_DELIVERY,
  isDeliveryTrackableStatus,
  isLiveTrackableStatus,
  legForStatus,
  loadDestination,
  loadAgentDisplay,
} = require('./liveTrackingRtdb');

/** The driver's real number: this endpoint is admin-only (the customer app only gets a masked one). */
async function loadDriverContact(id) {
  if (!id) return { phoneNum: null, countryCode: null };
  const u = await users.findByPk(id, { attributes: ['id', 'phoneNum', 'countryCode'] });
  return { phoneNum: (u && u.phoneNum) || null, countryCode: (u && u.countryCode) || null };
}

const TRACKABLE_STATUSES = [
  PRE_TRIP_STATUS_PICKUP,
  ACTIVE_STATUS_PICKUP,
  PRE_TRIP_STATUS_DELIVERY,
  ACTIVE_STATUS_DELIVERY,
];

/** A fix older than this is shown as "no recent signal". */
const STALE_FIX_MS = 2 * 60 * 1000;
const LIST_LIMIT = 200;

const BOOKING_ATTRS = [
  'id',
  'orderTrackId',
  'zoneId',
  'customerId',
  'driverId',
  'deliveryDriverId',
  'bookingStatusId',
  'pickupAddresId',
  'dropOffAddressId',
];

function driverIdFor(row) {
  return isDeliveryTrackableStatus(row.bookingStatusId)
    ? row.deliveryDriverId || row.driverId
    : row.driverId;
}

function cleanFix(location) {
  if (!location || typeof location !== 'object') return null;
  const lat = Number(location.lat);
  const lng = Number(location.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const updatedAt = Number(location.updatedAt) || null;
  const heading = Number(location.heading);
  const speed = Number(location.speed);
  return {
    lat,
    lng,
    updatedAt,
    heading: Number.isFinite(heading) ? heading : null,
    speed: Number.isFinite(speed) ? speed : null,
    stale: !updatedAt || Date.now() - updatedAt > STALE_FIX_MS,
  };
}

/**
 * The booking's tracking node from every configured Firebase project; the driver's GPS is
 * relayed between projects, so take the one with the newest fix.
 * @param {number} bookingId
 * @param {{ withRoute?: boolean }} [options] route is a long polyline: only the detail view needs it
 */
async function readBest(bookingId, { withRoute = false } = {}) {
  const projects = firebaseProjects.readyProjects();
  const reads = await Promise.all(
    projects.map(async ({ projectId }) => {
      try {
        return await rtdbAccess.guarded(projectId, `RTDB admin ${bookingId}`, async (db) => {
          const base = db.ref(`${LIVE_TRACKING_ROOT}/${bookingId}`);
          const [meta, location, route] = await Promise.all([
            base.child('meta').once('value'),
            base.child('location').once('value'),
            withRoute ? base.child('route').once('value') : Promise.resolve(null),
          ]);
          return { meta: meta.val(), location: location.val(), route: route ? route.val() : null };
        });
      } catch (err) {
        if (err.code !== 'RTDB_CIRCUIT_OPEN') {
          console.warn(`[liveTrackingAdmin] booking=${bookingId} project=${projectId}:`, err.message);
        }
        return null;
      }
    })
  );
  let best = null;
  for (const r of reads) {
    if (!r) continue;
    const at = Number(r.location && r.location.updatedAt) || 0;
    const bestAt = best ? Number(best.location && best.location.updatedAt) || 0 : -1;
    if (!best || at > bestAt) best = r;
  }
  // No position anywhere yet: the meta (round words) of whichever project has one.
  if (best && !best.meta) {
    const withMeta = reads.find((r) => r && r.meta);
    if (withMeta) best = { ...best, meta: withMeta.meta };
  }
  return best;
}

function statusLabel(statusId) {
  switch (Number(statusId)) {
    case PRE_TRIP_STATUS_PICKUP: return 'Driver assigned, pickup not started';
    case ACTIVE_STATUS_PICKUP: return 'Driver on the way to collect';
    case PRE_TRIP_STATUS_DELIVERY: return 'Driver assigned, delivery not started';
    case ACTIVE_STATUS_DELIVERY: return 'Out for delivery';
    default: return null;
  }
}

/** What the order's customer is told while other stops come first; null outside a round. */
function roundOf(node) {
  const q = node && node.meta && node.meta.queue;
  if (!q || typeof q !== 'object' || !q.state) return null;
  return {
    state: String(q.state),
    stopsBefore: Number(q.stopsBefore) || 0,
    window: q.window || null,
    late: q.late === true,
    seesDriver: q.seesDriver === true,
  };
}

function shape(row, { node, destination, agent, elsewhere = null }) {
  const statusId = Number(row.bookingStatusId);
  const leg = legForStatus(statusId);
  const started = statusId === ACTIVE_STATUS_PICKUP || statusId === ACTIVE_STATUS_DELIVERY;
  let fix = cleanFix(node && node.location);
  if (fix && node.location.via != null) fix.viaBookingId = Number(node.location.via) || null;
  // Staff see the driver wherever they are: with other stops first, this trip's own node has
  // no position (only the stop the driver is heading to gets one).
  if (!fix && started && elsewhere) fix = elsewhere;
  return {
    bookingId: row.id,
    orderTrackId: row.orderTrackId,
    bookingStatusId: statusId,
    statusLabel: statusLabel(statusId),
    leg,
    started,
    driver: { id: driverIdFor(row) || null, ...agent },
    destination,
    location: fix,
    round: roundOf(node),
  };
}

/** The driver's other trips under way (they may be heading to one of them first). */
async function otherTripsOf(driverId, bookingId) {
  if (!driverId) return [];
  return booking.findAll({
    attributes: ['id', 'orderTrackId'],
    where: {
      id: { [Op.ne]: bookingId },
      [Op.or]: [
        { bookingStatusId: ACTIVE_STATUS_PICKUP, driverId },
        { bookingStatusId: ACTIVE_STATUS_DELIVERY, deliveryDriverId: driverId },
        { bookingStatusId: ACTIVE_STATUS_DELIVERY, deliveryDriverId: null, driverId },
      ],
    },
    order: [['id', 'DESC']],
    limit: 10,
  });
}

/** The newest position the driver sent under any of these trips, marked with where it came from. */
function newestOf(candidates) {
  let best = null;
  for (const { trip, node } of candidates) {
    const fix = cleanFix(node && node.location);
    if (!fix) continue;
    if (!best || (fix.updatedAt || 0) > (best.updatedAt || 0)) {
      best = { ...fix, viaBookingId: trip.id, viaOrderTrackId: trip.orderTrackId || null };
    }
  }
  return best;
}

/**
 * One booking, for the order page. `zoneId`: the admin's forced zone (null = every zone).
 * @returns {Promise<null | object>} null when the booking does not exist or is outside the zone
 */
async function getBookingTracking(bookingId, { zoneId = null } = {}) {
  const row = await booking.findByPk(bookingId, { attributes: BOOKING_ATTRS });
  if (!row) return null;
  if (zoneId != null && Number(row.zoneId) !== Number(zoneId)) return null;

  const statusId = Number(row.bookingStatusId);
  if (!isLiveTrackableStatus(statusId)) {
    return { bookingId: row.id, orderTrackId: row.orderTrackId, bookingStatusId: statusId, enabled: false };
  }

  const leg = legForStatus(statusId);
  const [node, destination, agent, contact] = await Promise.all([
    readBest(bookingId, { withRoute: true }),
    loadDestination(row, leg),
    loadAgentDisplay(driverIdFor(row)),
    loadDriverContact(driverIdFor(row)),
  ]);
  let elsewhere = null;
  const started = [ACTIVE_STATUS_PICKUP, ACTIVE_STATUS_DELIVERY].includes(statusId);
  if (started && !cleanFix(node && node.location)) {
    const trips = await otherTripsOf(driverIdFor(row), row.id);
    const nodes = await Promise.all(trips.map((t) => readBest(t.id)));
    elsewhere = newestOf(trips.map((trip, i) => ({ trip, node: nodes[i] })));
  }
  const out = shape(row, { node, destination, agent: { ...agent, ...contact }, elsewhere });
  out.enabled = true;
  out.route = node && node.route ? node.route : null;
  return out;
}

/**
 * Every booking with a driver assigned for pickup or delivery, with the latest fix.
 * @returns {Promise<{ items: object[], truncated: boolean }>}
 */
async function listActiveTracking({ zoneId = null } = {}) {
  const where = { bookingStatusId: { [Op.in]: TRACKABLE_STATUSES } };
  if (zoneId != null) where.zoneId = Number(zoneId);
  const rows = await booking.findAll({
    attributes: BOOKING_ATTRS,
    where,
    order: [['id', 'DESC']],
    limit: LIST_LIMIT + 1,
  });
  const truncated = rows.length > LIST_LIMIT;
  const page = rows.slice(0, LIST_LIMIT);

  const driverIds = [...new Set(page.map(driverIdFor).filter(Boolean))];
  const driverRows = driverIds.length
    ? await users.findAll({ attributes: ['id', 'firstName', 'lastName', 'phoneNum', 'countryCode'], where: { id: { [Op.in]: driverIds } } })
    : [];
  const drivers = new Map(
    driverRows.map((d) => [
      d.id,
      {
        name: [d.firstName, d.lastName].filter(Boolean).join(' ').trim() || null,
        phoneNum: d.phoneNum || null,
        countryCode: d.countryCode || null,
      },
    ])
  );

  const read = await Promise.all(
    page.map(async (row) => {
      const leg = legForStatus(row.bookingStatusId);
      const [node, destination] = await Promise.all([
        readBest(row.id),
        loadDestination(row, leg),
      ]);
      return { row, node, destination };
    })
  );
  // Per driver, the newest position under any of their trips in this list.
  const byDriver = new Map();
  for (const r of read) {
    const id = driverIdFor(r.row);
    if (!id) continue;
    if (!byDriver.has(id)) byDriver.set(id, []);
    byDriver.get(id).push({ trip: r.row, node: r.node });
  }
  const items = read.map(({ row, node, destination }) => {
    const id = driverIdFor(row);
    const others = (byDriver.get(id) || []).filter((c) => c.trip.id !== row.id);
    return shape(row, {
      node,
      destination,
      agent: (id && drivers.get(id)) || { name: null, phoneNum: null, countryCode: null },
      elsewhere: newestOf(others),
    });
  });
  return { items, truncated };
}

module.exports = { getBookingTracking, listActiveTracking, TRACKABLE_STATUSES, STALE_FIX_MS, newestOf, roundOf };
