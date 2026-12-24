'use strict';

/**
 * Drivers' rounds: which stop comes when, kept on the server so every customer is told the same
 * thing whatever app version the driver has. The rules are in utils/driverRound.js; this file
 * loads and saves the stops, tells the customers' live maps and sends the pushes.
 *
 * A stop enters a round when the driver plans it (saveRound) or taps "I'm on the way". Planning
 * changes nothing on the order itself: the card is charged and the status changes only when the
 * driver sets off to it, as before. Stops leave by the booking's own status, whoever changes it
 * (driver, admin, customer, a job): see watchBookings.
 */

const { Op } = require('sequelize');
const models = require('../../models');
const {
  PHASE,
  STATE,
  phaseOf,
  orderBySlot,
  orderAfterSettingOff,
  orderAsAsked,
  describeRound,
  customerView,
  hidesDriver,
  hidesRoute,
  windowText,
  waitingMessage,
  followingMessage,
  nextMessage,
} = require('../../utils/driverRound');
const { slotWindowInZone } = require('../../utils/bookingPunctuality');
const { slotDayOf } = require('../support/supportOrderTiming');
const { ValidationError } = require('../../middlewares/universalErrorHandler');

const HOUR = 60 * 60 * 1000;
/** The driver app forgets a trip after 12 h too. */
const TRIP_FORGOTTEN_AFTER = 12 * HOUR;
const PLAN_FORGOTTEN_AFTER = 18 * HOUR;
const SUGGEST_WITHIN = 3 * HOUR;
const MAX_STOPS = 40;
const SWEEP_EVERY = 60 * 1000;

const BOOKING_ATTRS = [
  'id', 'orderTrackId', 'customerId', 'driverId', 'deliveryDriverId', 'bookingStatusId',
  'laundryShopId', 'zoneId', 'operationalTimeZone', 'pickupAddresId', 'dropOffAddressId',
  'collectionDate', 'collectionTimeFrom', 'collectionTimeTo',
  'deliveryDate', 'deliveryTimeFrom', 'deliveryTimeTo',
];

/** One change at a time per driver. The unique index covers a second server process. */
const queues = new Map();
function inTurn(driverId, fn) {
  const before = queues.get(driverId) || Promise.resolve();
  const run = before.catch(() => {}).then(fn);
  queues.set(driverId, run);
  const done = () => { if (queues.get(driverId) === run) queues.delete(driverId); };
  run.then(done, done);
  return run;
}

const settings = () => require('../Admin/runtimeSettingsService');
const isEnabled = () => settings().getBoolean('driverRoundEnabled');
const tracking = () => require('../../utils/liveTrackingRtdb');
const mirror = () => require('../../utils/liveTrackingRoundMirror');

// ── Loading ────────────────────────────────────────────────────────────────

/** Pickup: the order's driver. Delivery: its delivery driver, else the shop's owner. */
async function assigneesOf(bookings) {
  const shopIds = [...new Set(bookings
    .filter((b) => phaseOf(b.bookingStatusId)?.leg === 'delivery' && !b.deliveryDriverId && b.laundryShopId)
    .map((b) => b.laundryShopId))];
  const shops = shopIds.length
    ? await models.addressDb.findAll({ where: { id: { [Op.in]: shopIds } }, attributes: ['id', 'userId'] })
    : [];
  const owner = new Map(shops.map((s) => [s.id, s.userId]));
  return new Map(bookings.map((b) => {
    const leg = phaseOf(b.bookingStatusId)?.leg;
    const id = leg === 'delivery' ? b.deliveryDriverId || owner.get(b.laundryShopId) : b.driverId;
    return [b.id, id ? Number(id) : null];
  }));
}

async function zoneTimeZone(bookingRow) {
  const { resolveBookingOperationalTimeZone } = require('../../utils/countryTimeZone');
  return resolveBookingOperationalTimeZone(bookingRow).catch(() => 'Europe/London');
}

const hhmm = (t) => (t == null ? null : String(t).slice(0, 5));

/** What the rules need to know about a booking's trip. */
async function tripOf(row, addresses) {
  const { leg, phase } = phaseOf(row.bookingStatusId);
  const delivery = leg === 'delivery';
  const day = slotDayOf(delivery ? row.deliveryDate : row.collectionDate);
  const from = hhmm(delivery ? row.deliveryTimeFrom : row.collectionTimeFrom);
  const to = hhmm(delivery ? row.deliveryTimeTo : row.collectionTimeTo);
  const timeZone = await zoneTimeZone(row);
  const slot = slotWindowInZone(day, from, to, timeZone);
  const address = addresses.get(delivery ? row.dropOffAddressId : row.pickupAddresId) || null;
  const lat = parseFloat(address?.lat);
  const lng = parseFloat(address?.lng);
  return {
    bookingId: row.id,
    booking: row,
    leg,
    phase,
    timeZone,
    slotDay: day,
    slotFromText: from,
    slotToText: to,
    slotFrom: slot?.start ?? null,
    slotTo: slot?.end ?? null,
    point: Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null,
    address,
  };
}

async function tripsOf(rows) {
  const ids = [...new Set(rows
    .map((r) => (phaseOf(r.bookingStatusId).leg === 'delivery' ? r.dropOffAddressId : r.pickupAddresId))
    .filter(Boolean))];
  const found = ids.length
    ? await models.addressDb.findAll({
      where: { id: { [Op.in]: ids } },
      attributes: ['id', 'streetAddress', 'district', 'province', 'postalcode', 'lat', 'lng'],
    })
    : [];
  const addresses = new Map(found.map((a) => [a.id, a]));
  return Promise.all(rows.map((r) => tripOf(r, addresses)));
}

const withRow = (trip, row) => ({
  ...trip,
  row,
  position: row.position,
  placed: Boolean(row.placed),
  driveSeconds: row.driveSeconds,
  driveFromBookingId: row.driveFromBookingId,
  startedAt: row.startedAt,
  arrivedAt: row.arrivedAt,
  windowFrom: row.windowFrom,
  windowTo: row.windowTo,
});

const openRows = (where) => models.driverRoundStop.findAll({ where: { ...where, closedAt: null } });

/** The driver's open stops with their trips; rows whose order moved on are closed here. */
async function loadStops(driverId, { close = false, now = Date.now() } = {}) {
  const rows = await openRows({ driverId });
  if (!rows.length) return [];
  const bookings = await models.booking.findAll({
    where: { id: { [Op.in]: rows.map((r) => r.bookingId) } },
    attributes: BOOKING_ATTRS,
  });
  const byId = new Map(bookings.map((b) => [b.id, b]));
  const assignees = await assigneesOf(bookings);
  const keep = [];
  for (const row of rows) {
    const b = byId.get(row.bookingId);
    const phase = b && phaseOf(b.bookingStatusId);
    let over = null;
    if (!phase || phase.leg !== row.leg) over = b ? `status_${b.bookingStatusId}` : 'no_booking';
    else if (assignees.get(b.id) !== Number(driverId)) over = 'other_driver';
    else if (row.startedAt && now - row.startedAt.getTime() > TRIP_FORGOTTEN_AFTER) over = 'forgotten';
    else if (!row.startedAt && now - row.updatedAt.getTime() > PLAN_FORGOTTEN_AFTER) over = 'forgotten';
    if (!over) keep.push({ row, booking: b });
    else if (close) await closeRow(row, over);
  }
  const trips = await tripsOf(keep.map((k) => k.booking));
  return trips.map((trip, i) => withRow(trip, keep[i].row));
}

async function closeRow(row, reason) {
  await row.update({ closedAt: new Date(), closeReason: reason });
  lastSent.delete(row.bookingId);
  mirror().forgetTrip(row.bookingId);
}

/** Puts an order in the round (again); a row from an earlier day starts clean. */
async function openRow(driverId, bookingId, leg, position) {
  const fresh = {
    position, placed: false, driveSeconds: null, driveFromBookingId: null, windowFrom: null, windowTo: null,
    startedAt: null, arrivedAt: null, waitToldAt: null, nextToldAt: null, followToldAt: null,
    closedAt: null, closeReason: null,
  };
  const [row, created] = await models.driverRoundStop.findOrCreate({
    where: { driverId, bookingId, leg },
    defaults: fresh,
  });
  if (!created && row.closedAt) await row.update(fresh);
  return row;
}

async function saveOrder(stops, orderedIds, { placed = null } = {}) {
  const place = new Map(orderedIds.map((id, i) => [id, i]));
  for (const stop of stops) {
    const position = place.get(stop.bookingId);
    const next = { position, ...(placed == null ? {} : { placed }) };
    if (stop.row.position !== position || (placed != null && stop.row.placed !== placed)) await stop.row.update(next);
    stop.position = position;
    if (placed != null) stop.placed = placed;
  }
}

// ── What each stop's customer sees ─────────────────────────────────────────

async function roundOptions() {
  const [minutesPerStop, vanStops] = await Promise.all([
    settings().getInteger('driverRoundMinutesPerStop'),
    settings().getInteger('driverRoundVanStops'),
  ]);
  return { minutesPerStop, vanStops };
}

/** bookingId → what its live map was last sent. */
const lastSent = new Map();

async function describe(stops, { now = Date.now() } = {}) {
  const { minutesPerStop, vanStops } = await roundOptions();
  const started = stops.filter((s) => s.phase === PHASE.ON_THE_WAY);
  let driver = null;
  let routeEtaSeconds = null;
  const first = describeRound(stops, { now, minutesPerStop, vanStops })[0];
  if (started.length && first) {
    // The current trip's live map holds the driver's position and road time.
    const node = await tracking().getLiveTrackingSnapshot(
      started.some((s) => s.bookingId === first.bookingId) ? first.bookingId : started[0].bookingId
    ).catch(() => null);
    const at = node?.location;
    if (at && Number.isFinite(Number(at.lat)) && Number.isFinite(Number(at.lng))) {
      driver = { lat: Number(at.lat), lng: Number(at.lng) };
    }
    const route = node?.route;
    if (route && first.state === STATE.LIVE && Number(route.etaSeconds) > 0) {
      const age = Math.max(0, now - (Number(route.updatedAt) || now)) / 1000;
      if (age < 10 * 60) routeEtaSeconds = Math.max(60, Number(route.etaSeconds) - age);
    }
  }
  return describeRound(stops, { now, driver, routeEtaSeconds, minutesPerStop, vanStops });
}

/** Brings one driver's round in line with the orders and tells whoever it changed for. */
async function refresh(driverId, { now = Date.now() } = {}) {
  let stops = await loadStops(driverId, { close: true, now });
  const justStarted = new Set();
  for (const stop of stops) {
    if (stop.phase === PHASE.ON_THE_WAY && !stop.row.startedAt) {
      await stop.row.update({ startedAt: new Date(now), arrivedAt: null });
      stop.startedAt = stop.row.startedAt;
      justStarted.add(stop.bookingId);
      await saveOrder(stops, orderAfterSettingOff(stops, stop.bookingId));
    }
    if (stop.phase === PHASE.ARRIVED && !stop.row.arrivedAt) {
      await stop.row.update({ arrivedAt: new Date(now), startedAt: stop.row.startedAt || new Date(now) });
      stop.arrivedAt = stop.row.arrivedAt;
    }
  }
  const entries = await describe(stops, { now });
  const byId = new Map(stops.map((s) => [s.bookingId, s]));
  // Before the maps are told: a customer taken off the list must not get one more position.
  mirror().setRound(driverId, {
    sources: stops.filter((s) => s.phase === PHASE.ON_THE_WAY).map((s) => s.bookingId),
    targets: entries.filter((e) => e.seesDriver && e.phase === PHASE.ON_THE_WAY).map((e) => e.bookingId),
  });
  for (const entry of entries) {
    const stop = byId.get(entry.bookingId);
    const { row } = stop;
    const wasWaiting = row.windowFrom != null;
    const changes = {};
    if ((row.windowFrom?.getTime() ?? null) !== entry.windowFrom) changes.windowFrom = entry.windowFrom && new Date(entry.windowFrom);
    if ((row.windowTo?.getTime() ?? null) !== entry.windowTo) changes.windowTo = entry.windowTo && new Date(entry.windowTo);
    const isNext = entry.state === STATE.LIVE && !row.nextToldAt;
    if (isNext) changes.nextToldAt = new Date(now);
    const following = entry.state === STATE.WAITING && entry.seesDriver && !row.followToldAt;
    if (following) changes.followToldAt = new Date(now);
    if (Object.keys(changes).length) await row.update(changes);
    // Setting off to them already sends "Driver on the way".
    if (isNext && wasWaiting && !justStarted.has(entry.bookingId)) push(stop, nextMessage(stop.leg));
    // Set off to just now: the "stops before you" push already went (settingOffMessage).
    if (following && !justStarted.has(entry.bookingId)) {
      push(stop, followingMessage(customerView(entry, stop.timeZone), stop.leg));
    }
    await tellLiveMap(entry, stop.timeZone);
  }
  return { stops, entries };
}

async function tellLiveMap(entry, timeZone) {
  const view = customerView(entry, timeZone);
  const text = JSON.stringify(view);
  if (lastSent.get(entry.bookingId) === text) return;
  const ok = await tracking()
    .setLiveTrackingQueue(entry.bookingId, view, { hideDriver: hidesDriver(view), hideRoute: hidesRoute(view) })
    .catch((err) => { console.warn(`[driverRound] live map booking=${entry.bookingId}:`, err.message); return false; });
  if (ok) lastSent.set(entry.bookingId, text);
}

function push(stop, message) {
  const { sendNotification } = require('../../utils/notification');
  sendNotification(stop.booking.customerId, message.title, message.body, {
    bookingId: String(stop.bookingId),
    type: 'DRIVER_ROUND',
  }).catch((err) => console.warn(`[driverRound] push booking=${stop.bookingId}:`, err.message));
}

// ── Called by the rest of the server ───────────────────────────────────────

/** When the trip on this leg was last set off to, from the order's history; null when unknown. */
async function setOffAt(bookingId, leg) {
  const h = await models.bookingHistory.findOne({
    where: { bookingId, bookingStatusId: leg === 'delivery' ? 13 : 4 },
    order: [['createdAt', 'DESC']],
    attributes: ['createdAt'],
  });
  return h?.createdAt ?? null;
}

/** Long enough for the status change's own history row to be written. */
const STALE_RECHECK_MS = 5000;

/**
 * An order's status or driver changed: update every round it is (or now belongs) in.
 * An order left "on the way" for longer than a trip is remembered (a test, a forgotten tap)
 * does not come back as a trip started now when something else about it changes: it would
 * stand before the customers the driver is really heading to.
 */
async function onBookingChanged(bookingId, { recheck = true } = {}) {
  if (!(await isEnabled())) return;
  const id = Number(bookingId);
  const [row, rows] = await Promise.all([
    models.booking.findByPk(id, { attributes: BOOKING_ATTRS }),
    openRows({ bookingId: id }),
  ]);
  const drivers = new Set(rows.map((r) => Number(r.driverId)));
  const trip = row && phaseOf(row.bookingStatusId);
  const driverId = trip ? (await assigneesOf([row])).get(id) : null;
  let joins = Boolean(trip?.phase === PHASE.ON_THE_WAY && driverId);
  if (joins && !rows.some((r) => Number(r.driverId) === driverId && r.leg === trip.leg)) {
    const at = await setOffAt(id, trip.leg);
    if (at && Date.now() - new Date(at).getTime() > TRIP_FORGOTTEN_AFTER) {
      joins = false;
      console.log(`[driverRound] booking=${id} not added: on the way since ${new Date(at).toISOString()}`);
      // The history row of a status change made just now may not be written yet.
      if (recheck) {
        const t = setTimeout(() => {
          onBookingChanged(id, { recheck: false })
            .catch((err) => console.error(`[driverRound] booking=${id}:`, err.message));
        }, STALE_RECHECK_MS);
        t.unref?.();
      }
    }
  }
  if (joins) drivers.add(driverId);
  for (const d of drivers) {
    await inTurn(d, async () => {
      if (joins && d === driverId) {
        const last = await models.driverRoundStop.max('position', { where: { driverId: d, closedAt: null } });
        await openRow(d, id, trip.leg, (Number(last) || 0) + 1);
      }
      await refresh(d);
    });
  }
}

/** The same, never throwing: for callers whose own work must not fail because of it. */
const noteBookingChange = (bookingId) => onBookingChanged(bookingId)
  .catch((err) => console.error(`[driverRound] booking=${bookingId}:`, err.message));

const SCHEDULED = Object.freeze({ state: STATE.SCHEDULED });

/**
 * What the customer of this order may be shown now. Null: nothing to add (a trip in no round,
 * or no trip at all).
 */
async function viewForBooking(bookingId) {
  if (!(await isEnabled())) return null;
  const [row] = await openRows({ bookingId: Number(bookingId) });
  if (!row) {
    const b = await models.booking.findByPk(bookingId, { attributes: ['id', 'bookingStatusId'] });
    return phaseOf(b?.bookingStatusId)?.phase === PHASE.PLANNED ? SCHEDULED : null;
  }
  const stops = await loadStops(row.driverId);
  const entry = describeRound(stops, await roundOptions()).find((e) => e.bookingId === Number(bookingId));
  if (!entry) return null;
  // The window the customer was told, not a new one from what is known here.
  if (entry.windowFrom != null && row.windowFrom && row.windowTo) {
    entry.windowFrom = row.windowFrom.getTime();
    entry.windowTo = row.windowTo.getTime();
  }
  return customerView(entry, stops.find((s) => s.bookingId === entry.bookingId).timeZone);
}

/**
 * The order the driver is heading to now, the only one whose customer may see them; null when
 * they are at an address or have not set off.
 */
async function currentStopOf(driverId) {
  if (!(await isEnabled())) return null;
  const live = describeRound(await loadStops(Number(driverId))).find((e) => e.state === STATE.LIVE);
  return live?.bookingId ?? null;
}

/**
 * The push for a driver who has just set off: the usual text when this customer is next,
 * otherwise how many stops come first.
 */
async function settingOffMessage(bookingId, usual) {
  try {
    await onBookingChanged(bookingId);
    const view = await viewForBooking(bookingId);
    if (!view || view.state !== STATE.WAITING) return usual;
    const [row] = await openRows({ bookingId: Number(bookingId) });
    await row.update({ waitToldAt: new Date() });
    // May watch the van already: say so, not only how many stops come first.
    return (view.seesDriver ? followingMessage(view, row.leg) : waitingMessage(view, row.leg)) || usual;
  } catch (err) {
    console.error(`[driverRound] message booking=${bookingId}:`, err.message);
    return usual;
  }
}

// ── The driver's own screen ────────────────────────────────────────────────

async function candidatesFor({ userId, shopOwnerId }) {
  const shop = await models.addressDb.findOne({
    where: { userId: shopOwnerId, addressType: 'LaundaryShopAddress' },
    attributes: ['id', 'zoneId', 'countryId'],
  });
  if (!shop) return [];
  const { requireShopTimeZone } = require('../../utils/countryTimeZone');
  const { shopDays } = require('../../utils/shopDayRange');
  const { today, tomorrow } = shopDays(await requireShopTimeZone(shop));
  const isOwner = Number(userId) === Number(shopOwnerId);
  const onDay = { [Op.gte]: today, [Op.lt]: tomorrow };
  const rows = await models.booking.findAll({
    attributes: BOOKING_ATTRS,
    where: {
      laundryShopId: shop.id,
      [Op.or]: [
        { bookingStatusId: 3, driverId: userId, collectionDate: onDay },
        {
          bookingStatusId: 12,
          deliveryDriverId: isOwner ? { [Op.or]: [userId, null] } : userId,
          deliveryDate: onDay,
        },
      ],
    },
    limit: 100,
  });
  return tripsOf(rows);
}

async function customerNames(trips) {
  const ids = [...new Set(trips.map((t) => t.booking.customerId).filter(Boolean))];
  if (!ids.length) return new Map();
  const rows = await models.users.findAll({
    where: { id: { [Op.in]: ids } },
    attributes: ['id', 'firstName', 'lastName'],
  });
  return new Map(rows.map((u) => [u.id, [u.firstName, u.lastName].filter(Boolean).join(' ').trim()]));
}

function driverCard(trip, names, entry = null) {
  const a = trip.address;
  return {
    bookingId: trip.bookingId,
    orderTrackId: trip.booking.orderTrackId,
    bookingStatusId: Number(trip.booking.bookingStatusId),
    leg: trip.leg,
    phase: trip.phase,
    customerName: names.get(trip.booking.customerId) || null,
    address: a ? [a.streetAddress, a.district, a.province, a.postalcode].filter(Boolean).join(', ') : null,
    location: trip.point,
    slotFrom: trip.slotFromText,
    slotTo: trip.slotToText,
    ...(entry ? {
      state: entry.state,
      stopsBefore: entry.stopsBefore,
      expected: windowText(entry, trip.timeZone),
      late: entry.late,
    } : {}),
  };
}

/** Roads between one stop and the next whose driving time is not known yet. */
function drivesNeeded(entries, byId) {
  const out = [];
  for (let i = 1; i < entries.length; i += 1) {
    const from = byId.get(entries[i - 1].bookingId);
    const to = byId.get(entries[i].bookingId);
    if (!from.point || !to.point) continue;
    if (to.row.driveFromBookingId === from.bookingId && to.row.driveSeconds != null) continue;
    out.push({ fromBookingId: from.bookingId, toBookingId: to.bookingId, from: from.point, to: to.point });
  }
  return out;
}

async function roundAnswer(actor, { stops, entries }) {
  const byId = new Map(stops.map((s) => [s.bookingId, s]));
  const others = (await candidatesFor(actor)).filter((t) => !byId.has(t.bookingId));
  const names = await customerNames([...stops, ...others]);
  const soonest = others.reduce((min, t) => Math.min(min, t.slotFrom?.getTime() ?? Infinity), Infinity);
  const suggestUntil = Math.max(Date.now(), Number.isFinite(soonest) ? soonest : 0) + SUGGEST_WITHIN;
  const current = entries.find((e) => e.state === STATE.LIVE) || null;
  return {
    enabled: true,
    currentBookingId: current?.bookingId ?? null,
    stops: entries.map((e) => driverCard(byId.get(e.bookingId), names, e)),
    available: orderBySlot(others).map((t) => ({
      ...driverCard(t, names),
      suggested: t.slotFrom != null && t.slotFrom.getTime() <= suggestUntil,
    })),
    drivesNeeded: drivesNeeded(entries, byId),
  };
}

/**
 * Trips already under way that no round knows about: set off to before this server version, or
 * while the setting was off. Without this the driver's app would stop sharing them.
 */
async function adoptTripsUnderWay({ userId, shopOwnerId }) {
  const isOwner = Number(userId) === Number(shopOwnerId);
  const ownShop = isOwner && await models.addressDb.findOne({
    where: { userId: shopOwnerId, addressType: 'LaundaryShopAddress' }, attributes: ['id'],
  });
  const underWay = await models.booking.findAll({
    attributes: BOOKING_ATTRS,
    where: {
      [Op.or]: [
        { bookingStatusId: 4, driverId: userId },
        { bookingStatusId: 13, deliveryDriverId: userId },
        ...(ownShop ? [{ bookingStatusId: 13, deliveryDriverId: null, laundryShopId: ownShop.id }] : []),
      ],
    },
    order: [['id', 'DESC']],
    limit: 100,
  });
  if (!underWay.length) return;
  const ids = underWay.map((b) => b.id);
  const [known, history] = await Promise.all([
    models.driverRoundStop.findAll({
      where: { driverId: userId, bookingId: { [Op.in]: ids }, startedAt: { [Op.ne]: null } },
      attributes: ['bookingId', 'leg'],
    }),
    models.bookingHistory.findAll({
      where: {
        bookingId: { [Op.in]: ids },
        bookingStatusId: { [Op.in]: [4, 13] },
        createdAt: { [Op.gte]: new Date(Date.now() - TRIP_FORGOTTEN_AFTER) },
      },
      attributes: ['bookingId', 'bookingStatusId', 'createdAt'],
    }),
  ]);
  const inRounds = new Set(known.map((k) => `${k.bookingId}:${k.leg}`));
  const setOff = new Map(history.map((h) => [`${h.bookingId}:${phaseOf(h.bookingStatusId).leg}`, h.createdAt]));
  const trips = (await tripsOf(underWay)).filter((t) => {
    const key = `${t.bookingId}:${t.leg}`;
    return setOff.has(key) && !inRounds.has(key);
  });
  let position = Number(await models.driverRoundStop.max('position', { where: { driverId: userId, closedAt: null } })) || 0;
  for (const trip of orderBySlot(trips)) {
    position += 1;
    const row = await openRow(userId, trip.bookingId, trip.leg, position);
    // Told "Driver on the way" when they were set off to: no round pushes on top.
    await row.update({ startedAt: setOff.get(`${trip.bookingId}:${trip.leg}`), nextToldAt: new Date(), followToldAt: new Date() });
  }
}

/** GET: the driver's round and today's jobs not in it. `actor`: { userId, shopOwnerId }. */
async function getRound(actor) {
  if (!(await isEnabled())) return { enabled: false };
  const driverId = Number(actor.userId);
  return inTurn(driverId, async () => {
    await adoptTripsUnderWay(actor);
    return roundAnswer(actor, await refresh(driverId));
  });
}

/**
 * The driver starts the round, or changes it: these orders, in this order. Orders already set
 * off to stay in even when left out. New customers with stops before them are told.
 */
async function saveRound(actor, bookingIds) {
  if (!(await isEnabled())) return { enabled: false };
  const asked = Array.isArray(bookingIds) ? bookingIds.map(Number) : null;
  if (!asked || asked.some((id) => !Number.isInteger(id) || id <= 0)) {
    throw new ValidationError('bookingIds must be a list of order ids');
  }
  if (new Set(asked).size !== asked.length) throw new ValidationError('An order is in the list twice');
  if (asked.length > MAX_STOPS) throw new ValidationError(`A round can have at most ${MAX_STOPS} stops`);
  const driverId = Number(actor.userId);
  return inTurn(driverId, async () => {
    const before = (await refresh(driverId)).stops;
    const inRound = new Map(before.map((s) => [s.bookingId, s]));
    const available = new Map((await candidatesFor(actor)).map((t) => [t.bookingId, t]));
    const unknown = asked.filter((id) => !inRound.has(id) && !available.has(id));
    if (unknown.length) {
      throw new ValidationError(
        'Some orders changed and can no longer be in your round. Please check the list again.',
        { code: 'ROUND_CHANGED', bookingIds: unknown }
      );
    }
    for (const stop of before) {
      if (stop.phase === PHASE.PLANNED && !asked.includes(stop.bookingId)) {
        await closeRow(stop.row, 'taken_out');
        await tracking().setLiveTrackingQueue(stop.bookingId, SCHEDULED).catch(() => {});
      }
    }
    for (const id of asked) {
      if (!inRound.has(id)) await openRow(driverId, id, available.get(id).leg, MAX_STOPS);
    }
    const stops = await loadStops(driverId);
    await saveOrder(stops, orderAsAsked(stops, asked), { placed: true });
    const round = await refresh(driverId);
    for (const entry of round.entries) {
      const stop = round.stops.find((s) => s.bookingId === entry.bookingId);
      if (entry.state !== STATE.WAITING || stop.row.waitToldAt) continue;
      await stop.row.update({ waitToldAt: new Date() });
      push(stop, waitingMessage(customerView(entry, stop.timeZone), stop.leg));
    }
    return roundAnswer(actor, round);
  });
}

/** Road times between stops, measured by the driver's app (it has the Google Routes key). */
async function saveDriveTimes(actor, drives) {
  if (!(await isEnabled())) return { enabled: false };
  if (!Array.isArray(drives) || drives.length > MAX_STOPS) throw new ValidationError('drives must be a list');
  const driverId = Number(actor.userId);
  return inTurn(driverId, async () => {
    const rows = new Map((await openRows({ driverId })).map((r) => [r.bookingId, r]));
    for (const d of drives) {
      const seconds = Math.round(Number(d?.seconds));
      const to = rows.get(Number(d?.toBookingId));
      if (!to || !rows.has(Number(d?.fromBookingId)) || !(seconds >= 0 && seconds <= 6 * 3600)) continue;
      await to.update({ driveSeconds: seconds, driveFromBookingId: Number(d.fromBookingId) });
    }
    return roundAnswer(actor, await refresh(driverId));
  });
}

// ── Keeping rounds up to date ──────────────────────────────────────────────

/**
 * The order ids an update names. A soft-deleting model wraps the caller's where in AND. An
 * update that names none (by another column) is picked up by the next sweep.
 */
function bookingIdsIn(where) {
  if (!where || typeof where !== 'object') return [];
  const { id } = where;
  if (id != null) {
    if (Array.isArray(id)) return id;
    return typeof id === 'object' ? [].concat(id[Op.in] ?? id[Op.eq] ?? []) : [id];
  }
  return [].concat(where[Op.and] ?? []).flatMap(bookingIdsIn);
}

const WATCHED = ['bookingStatusId', 'driverId', 'deliveryDriverId'];

/**
 * Every change of an order's status or driver, wherever it is made, after it is committed.
 * Orders in no round cost one indexed lookup.
 */
function watchBookings() {
  const later = (id, options) => {
    const ids = [].concat(id ?? []);
    if (!ids.length) return;
    const run = () => ids.forEach((one) => { if (Number(one)) noteBookingChange(Number(one)); });
    if (options?.transaction?.afterCommit) options.transaction.afterCommit(run);
    else setImmediate(run);
  };
  models.booking.addHook('afterBulkUpdate', 'driverRound', (options) => {
    const fields = options.fields || Object.keys(options.attributes || {});
    if (!fields.some((f) => WATCHED.includes(f))) return;
    later(bookingIdsIn(options.where), options);
  });
  models.booking.addHook('afterUpdate', 'driverRound', (row, options) => {
    if (WATCHED.some((f) => (options.fields || []).includes(f))) later(row.id, options);
  });
}

async function sweep() {
  if (!(await isEnabled())) {
    // Setting turned off: the driver app shares every started trip itself again.
    mirror().stopAll();
    return;
  }
  const rows = await models.driverRoundStop.findAll({
    where: { closedAt: null }, attributes: ['driverId'], group: ['driverId'],
  });
  for (const { driverId } of rows) {
    await inTurn(Number(driverId), () => refresh(Number(driverId)))
      .catch((err) => console.error(`[driverRound] driver=${driverId}:`, err.message));
  }
}

let timer = null;
/** Times move on by themselves: look at every open round once a minute. */
function startDriverRoundJob() {
  if (timer) return;
  watchBookings();
  let busy = false;
  timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await sweep();
    } catch (err) {
      console.error('[driverRound] sweep:', err.message);
    } finally {
      busy = false;
    }
  }, SWEEP_EVERY);
  timer.unref?.();
}

module.exports = {
  onBookingChanged,
  noteBookingChange,
  viewForBooking,
  currentStopOf,
  settingOffMessage,
  getRound,
  saveRound,
  saveDriveTimes,
  startDriverRoundJob,
  watchBookings,
  sweep,
};
