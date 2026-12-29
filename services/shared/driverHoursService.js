'use strict';

/**
 * Drivers' hours: records every collection and delivery with its times, and adds them up for the
 * driver, their shop and the admin. The rules are in utils/driverHours.js.
 *
 * Trips follow the order's own status and driver, whoever changes them (driver, shop, admin,
 * customer, a job): see watchBookings. A sweep every minute catches what the hooks cannot see
 * (a raw query, a restart in the middle), with the time from the order's history.
 */

const { Op, QueryTypes } = require('sequelize');
const moment = require('moment-timezone');
const models = require('../../models');
const {
  OUTCOME, GIVE_UP_AFTER, DEFAULT_ZONE, tripStep, applyEvent, summarise, checkCorrection, safeZone,
} = require('../../utils/driverHours');
const shiftService = require('./driverShiftService');
const { ValidationError, NotFoundError } = require('../../middlewares/universalErrorHandler');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** An order "on the way" for longer than this is a leftover, not a trip to start recording. */
const ADOPT_WITHIN = 12 * HOUR;
const SWEEP_EVERY = 60 * 1000;
const MAX_RANGE_DAYS = 366;
const BOOKING_ATTRS = ['id', 'driverId', 'deliveryDriverId', 'bookingStatusId', 'laundryShopId', 'zoneId'];

const select = (sql, replacements) => models.sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
const keyOf = (bookingId, leg) => `${bookingId}:${leg}`;
const date = (v) => (v == null ? null : new Date(v));

/** One change at a time per order. The unique openKey covers a second server process. */
const queues = new Map();
function inTurn(bookingId, fn) {
  const before = queues.get(bookingId) || Promise.resolve();
  const run = before.catch(() => {}).then(fn);
  queues.set(bookingId, run);
  const done = () => { if (queues.get(bookingId) === run) queues.delete(bookingId); };
  run.then(done, done);
  return run;
}

// ── Recording ──────────────────────────────────────────────────────────────

async function shopOwnerOf(shopAddressId) {
  if (!shopAddressId) return null;
  const a = await models.addressDb.findByPk(shopAddressId, { attributes: ['id', 'userId'], paranoid: false });
  return a?.userId ? Number(a.userId) : null;
}

async function attemptFailed(bookingId, leg, since) {
  const row = await models.bookingAttempt.findOne({
    where: { bookingId, attemptType: leg, status: 'failed', failedAt: { [Op.gte]: new Date(since) } },
    attributes: ['id'],
  });
  return Boolean(row);
}

const values = (part) => Object.fromEntries(Object.entries(part)
  .map(([k, v]) => [k, /At$/.test(k) ? date(v) : v]));

async function record(bookingId, { statusId = null, at = Date.now() } = {}) {
  const b = await models.booking.findByPk(bookingId, { attributes: BOOKING_ATTRS });
  let open = await models.driverTrip.findOne({ where: { bookingId, openKey: { [Op.ne]: null } } });
  // A deleted order: nothing more to drive.
  const status = b ? Number(statusId ?? b.bookingStatusId) : 19;
  const step = tripStep(status);
  if (!open && !step && ![8, 16, 17].includes(status)) return;

  const shopOwnerId = b ? await shopOwnerOf(b.laundryShopId) : null;
  // Pickup: the order's driver. Delivery: its delivery driver, else the shop's owner.
  const driverOn = (leg) => Number((leg === 'delivery' ? b?.deliveryDriverId || shopOwnerId : b?.driverId) || 0) || null;

  if (!open && !step) {
    await recordFinishOnly(b, status, at, shopOwnerId, driverOn);
    return;
  }
  const leaving = open && step?.leg !== open.leg;
  const next = applyEvent(open, {
    statusId: status,
    at,
    driverId: driverOn(step?.leg ?? open.leg),
    failed: leaving ? await attemptFailed(bookingId, open.leg, open.startedAt) : false,
  });
  if (next.close) {
    // endedAt in the condition: another process may have closed it already.
    await models.driverTrip.update({ ...values(next.close), openKey: null }, { where: { id: open.id, endedAt: null } });
    open = null;
  }
  if (next.change) await models.driverTrip.update(values(next.change), { where: { id: open.id, endedAt: null } });
  // Changes made in the same moment can arrive in the wrong order: a late "arrived" or "collected"
  // must not open a second trip on a leg that is over.
  const late = step?.step > 1 && statusId != null && tripStep(b?.bookingStatusId)?.leg !== step.leg;
  if (next.start && !late) {
    try {
      await models.driverTrip.create({
        ...values(next.start), bookingId, shopOwnerId, shopAddressId: b.laundryShopId || null, zoneId: b.zoneId || null,
        openKey: keyOf(bookingId, next.start.leg),
      });
      await shiftService.noteSetOff(Number(next.start.driverId), new Date(next.start.startedAt).getTime());
    } catch (err) {
      if (err.name !== 'SequelizeUniqueConstraintError') throw err;
    }
  }
}

/**
 * The leg is done but no trip of it is open: either the server gave up on a forgotten one, which
 * gets its finish now, or the driver never tapped "I'm on the way", which an admin should see.
 */
async function recordFinishOnly(b, status, at, shopOwnerId, driverOn) {
  const leg = status === 8 ? 'pickup' : 'delivery';
  const last = await models.driverTrip.findOne({ where: { bookingId: b.id, leg }, order: [['id', 'DESC']] });
  if (last?.outcome === OUTCOME.NOT_FINISHED) {
    // Times an admin has set stay as they are.
    await last.update({
      outcome: OUTCOME.COMPLETED,
      ...(last.reviewedAt ? {} : { endedAt: date(at), customerDoneAt: last.customerDoneAt || date(at) }),
    });
    return;
  }
  // Delivered (16) and Completed (17) follow each other; one of them is enough.
  if (last && last.outcome === OUTCOME.COMPLETED) return;
  const driverId = driverOn(leg);
  if (!driverId) return;
  await models.driverTrip.create({
    driverId, bookingId: b.id, leg, shopOwnerId, shopAddressId: b.laundryShopId || null, zoneId: b.zoneId || null,
    startedAt: null, endedAt: date(at), customerDoneAt: date(at), outcome: OUTCOME.COMPLETED,
  });
}

/** Never throws: an order must not fail because its hours could not be written. */
const noteBooking = (bookingId, event) => inTurn(Number(bookingId), () => record(Number(bookingId), event))
  .catch((err) => console.error(`[driverHours] booking=${bookingId}:`, err.message));

const WATCHED = ['bookingStatusId', 'driverId', 'deliveryDriverId'];

/** The order ids an update names; see the same function in driverRoundService. */
function bookingIdsIn(where) {
  if (!where || typeof where !== 'object') return [];
  const { id } = where;
  if (id != null) {
    if (Array.isArray(id)) return id;
    return typeof id === 'object' ? [].concat(id[Op.in] ?? id[Op.eq] ?? []) : [id];
  }
  return [].concat(where[Op.and] ?? []).flatMap(bookingIdsIn);
}

function watchBookings() {
  const later = (ids, statusId, options) => {
    // The moment and the status of this change, not of when the row is written.
    const event = { at: Date.now(), statusId: Number(statusId) || null };
    const run = () => ids.forEach((id) => { if (Number(id)) noteBooking(id, event); });
    if (options?.transaction?.afterCommit) options.transaction.afterCommit(run);
    else setImmediate(run);
  };
  models.booking.addHook('afterBulkUpdate', 'driverHours', (options) => {
    const fields = options.fields || Object.keys(options.attributes || {});
    if (!fields.some((f) => WATCHED.includes(f))) return;
    later(bookingIdsIn(options.where), options.attributes?.bookingStatusId, options);
  });
  models.booking.addHook('afterUpdate', 'driverHours', (row, options) => {
    const fields = options.fields || [];
    if (WATCHED.some((f) => fields.includes(f))) later([row.id], fields.includes('bookingStatusId') ? row.bookingStatusId : null, options);
  });
}

/** When the order got its present status; null when its history does not say. */
async function statusSince(bookingId, statusId) {
  const h = await models.bookingHistory.findOne({
    where: { bookingId, bookingStatusId: statusId }, order: [['createdAt', 'DESC'], ['id', 'DESC']], attributes: ['createdAt'],
  });
  return h?.createdAt ? new Date(h.createdAt).getTime() : null;
}

async function sweep({ now = Date.now() } = {}) {
  // 1. Open trips whose order has moved on, and trips nobody closed.
  const open = await models.driverTrip.findAll({ where: { openKey: { [Op.ne]: null } } });
  const bookings = open.length
    ? await models.booking.findAll({ where: { id: { [Op.in]: open.map((t) => t.bookingId) } }, attributes: BOOKING_ATTRS })
    : [];
  const byId = new Map(bookings.map((b) => [b.id, b]));
  for (const t of open) {
    const b = byId.get(t.bookingId);
    if (b && tripStep(b.bookingStatusId)?.leg === t.leg) {
      const last = Math.max(...[t.startedAt, t.arrivedAt, t.customerDoneAt].filter(Boolean).map((d) => new Date(d).getTime()));
      if (now - last > GIVE_UP_AFTER) {
        await models.driverTrip.update(
          { endedAt: new Date(last), outcome: OUTCOME.NOT_FINISHED, openKey: null },
          { where: { id: t.id, endedAt: null } }
        );
        continue;
      }
    }
    const since = b ? await statusSince(b.id, b.bookingStatusId) : null;
    // Without a history row, or an older one than the trip: now.
    const at = since && since >= new Date(t.startedAt).getTime() ? Math.min(since, now) : now;
    await noteBooking(t.bookingId, { at });
  }
  // 2. Orders on the way without a trip.
  const missing = await select(
    `SELECT b.id, b.bookingStatusId
       FROM bookings b LEFT JOIN driver_trips t ON t.bookingId = b.id AND t.openKey IS NOT NULL
      WHERE b.deletedAt IS NULL AND b.bookingStatusId IN (4, 5, 6, 7, 13, 14) AND b.updatedAt >= :since AND t.id IS NULL
      LIMIT 200`,
    { since: new Date(now - ADOPT_WITHIN) }
  );
  for (const row of missing) {
    const { leg } = tripStep(row.bookingStatusId);
    const setOff = await statusSince(row.id, leg === 'delivery' ? 13 : 4);
    if (!setOff || now - setOff > ADOPT_WITHIN) continue;
    // Recorded and closed already (given up, or ended by an admin): not a new trip.
    const known = await models.driverTrip.count({ where: { bookingId: row.id, leg, startedAt: { [Op.gte]: new Date(setOff - 5000) } } });
    if (known) continue;
    for (const s of leg === 'delivery' ? [13, 14] : [4, 5, 7]) {
      const at = s === (leg === 'delivery' ? 13 : 4) ? setOff : await statusSince(row.id, s);
      if (at && at >= setOff && s <= Number(row.bookingStatusId)) await noteBooking(row.id, { statusId: s, at });
    }
  }
}

let timer = null;
function startDriverHoursJob() {
  if (timer) return;
  watchBookings();
  let busy = false;
  timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await sweep();
      await shiftService.sweepShifts();
    } catch (err) {
      console.error('[driverHours] sweep:', err.message);
    } finally {
      busy = false;
    }
  }, SWEEP_EVERY);
  timer.unref?.();
}

// ── Reading ────────────────────────────────────────────────────────────────

/** The days asked for, both included; without any: today. */
function rangeOf({ from, to } = {}, timeZone = DEFAULT_ZONE, now = Date.now()) {
  const today = moment.tz(now, timeZone).format('YYYY-MM-DD');
  const read = (v) => {
    if (v == null || v === '') return null;
    const text = String(v);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || !moment.utc(text, 'YYYY-MM-DD', true).isValid()) {
      throw new ValidationError('Dates must look like 2026-12-28');
    }
    return text;
  };
  const end = read(to) || (read(from) > today ? read(from) : today);
  const start = read(from) || (read(to) ? end : today);
  if (start > end) throw new ValidationError('The first day must be before the last day');
  if (moment.utc(end).diff(moment.utc(start), 'days') >= MAX_RANGE_DAYS) throw new ValidationError('Choose a year or less');
  return { from: start, to: end };
}

async function zoneOfShop(ownerId) {
  if (!ownerId) return DEFAULT_ZONE;
  const { getCountryContextFromShopUserId } = require('../../utils/countryTimeZone');
  return getCountryContextFromShopUserId(ownerId).then((c) => safeZone(c.ianaTimeZone)).catch(() => DEFAULT_ZONE);
}

/** Trips touching the days, with a day on either side: a trip may run past midnight. */
function tripsWhere({ from, to }) {
  return {
    sql: `(t.startedAt < :end AND (t.endedAt IS NULL OR t.endedAt >= :start)
           OR (t.startedAt IS NULL AND t.endedAt >= :start AND t.endedAt < :end))`,
    replacements: { start: new Date(moment.utc(from).valueOf() - DAY), end: new Date(moment.utc(to).valueOf() + 2 * DAY) },
  };
}

async function tripsOf(range, { driverId = null, shopOwnerId = null, shopAddressId = null, zoneId = null, details = false }) {
  const where = tripsWhere(range);
  const parts = [where.sql];
  const replacements = { ...where.replacements };
  for (const [key, value] of Object.entries({ driverId, shopOwnerId, shopAddressId, zoneId })) {
    if (value == null) continue;
    parts.push(`t.${key} = :${key}`);
    replacements[key] = value;
  }
  return select(
    details
      ? `SELECT t.*, b.orderTrackId, TRIM(CONCAT(COALESCE(c.firstName, ''), ' ', COALESCE(c.lastName, ''))) AS customerName,
                a.postalcode AS postcode, a.lat AS customerLat, a.lng AS customerLng, TRIM(CONCAT(COALESCE(r.firstName, ''), ' ', COALESCE(r.lastName, ''))) AS reviewedByName
           FROM driver_trips t
           LEFT JOIN bookings b ON b.id = t.bookingId
           LEFT JOIN users c ON c.id = b.customerId
           LEFT JOIN addressDbs a ON a.id = IF(t.leg = 'delivery', b.dropOffAddressId, b.pickupAddresId)
           LEFT JOIN users r ON r.id = t.reviewedByUserId
          WHERE ${parts.join(' AND ')} ORDER BY t.id`
      : `SELECT t.* FROM driver_trips t WHERE ${parts.join(' AND ')} ORDER BY t.id`,
    replacements
  );
}

/** The shifts touching the days, with where the driver was when `details`. */
async function shiftsOf({ from, to }, { driverId = null, shopOwnerId = null, shopAddressId = null, zoneId = null, details = false }) {
  const replacements = { start: new Date(moment.utc(from).valueOf() - DAY), end: new Date(moment.utc(to).valueOf() + 2 * DAY) };
  const parts = ['s.startedAt < :end', '(s.endedAt IS NULL OR s.endedAt >= :start)'];
  for (const [key, value] of Object.entries({ driverId, shopOwnerId, shopAddressId, zoneId })) {
    if (value == null) continue;
    parts.push(`s.${key} = :${key}`);
    replacements[key] = value;
  }
  const shifts = await select(
    `SELECT s.id, s.driverId, s.startedAt, s.endedAt, s.breaks, s.startedBy, s.endedBy, s.reviewedAt, s.reviewReason,
            TRIM(CONCAT(COALESCE(r.firstName, ''), ' ', COALESCE(r.lastName, ''))) AS reviewedByName
       FROM driver_shifts s LEFT JOIN users r ON r.id = s.reviewedByUserId
      WHERE ${parts.join(' AND ')} ORDER BY s.startedAt`,
    replacements
  );
  const track = details && shifts.length
    ? await select('SELECT kind, startedAt, endedAt, lat, lng, metres FROM driver_track_parts WHERE shiftId IN (:ids)', { ids: shifts.map((x) => x.id) })
    : [];
  return { shifts, track };
}

const nameOf = (u) => [u?.firstName, u?.lastName].filter(Boolean).join(' ').trim() || (u ? `Driver ${u.id}` : null);

/**
 * Work still to do per driver, now: collections not yet at the shop, and deliveries that are ready.
 * An order nobody was named for is the owner's, as on the shop's own board.
 */
async function openJobsOf(shopOwnerId) {
  const rows = await select(
    `SELECT IF(b.bookingStatusId >= 12, 'deliveries', 'pickups') AS leg,
            COALESCE(IF(b.bookingStatusId >= 12, b.deliveryDriverId, b.driverId), :owner) AS driverId, COUNT(*) AS n
       FROM bookings b JOIN addressDbs a ON a.id = b.laundryShopId AND a.userId = :owner
      WHERE b.deletedAt IS NULL AND (b.bookingStatusId BETWEEN 3 AND 7 OR b.bookingStatusId BETWEEN 12 AND 15)
      GROUP BY 1, 2`,
    { owner: shopOwnerId }
  );
  const by = new Map();
  for (const r of rows) {
    const id = Number(r.driverId);
    if (!by.has(id)) by.set(id, { pickups: 0, deliveries: 0 });
    by.get(id)[r.leg] = Number(r.n);
  }
  return (id) => by.get(Number(id)) || { pickups: 0, deliveries: 0 };
}

/** The jobs given to a driver or taken from them in the days, latest first. */
async function assignmentsOf(driverId, { from, to }, timeZone, shopOwnerId) {
  const rows = await select(
    `SELECT e.bookingId, b.orderTrackId, e.assignmentType AS leg, e.action, e.source, e.createdAt AS at, e.toUserId, e.reasonText,
            TRIM(CONCAT(COALESCE(o.firstName, ''), ' ', COALESCE(o.lastName, ''))) AS otherName
       FROM bookingAssignmentEvents e
       JOIN bookings b ON b.id = e.bookingId
       JOIN addressDbs a ON a.id = b.laundryShopId AND a.userId = :shopOwnerId
       LEFT JOIN users o ON o.id = IF(e.toUserId = :driverId, e.fromUserId, e.toUserId)
      WHERE e.action <> 'complete' AND (e.toUserId = :driverId OR e.fromUserId = :driverId)
        AND e.createdAt >= :start AND e.createdAt < :end
      ORDER BY e.id DESC LIMIT 200`,
    {
      driverId, shopOwnerId, start: moment.tz(from, timeZone).toDate(), end: moment.tz(to, timeZone).add(1, 'day').toDate(),
    }
  );
  return rows.map(({ toUserId, action, ...r }) => ({
    ...r,
    // An unassign names the driver it was taken from, whatever the other field says.
    given: action !== 'unassign' && Number(toUserId) === driverId,
    otherName: r.otherName || null,
  }));
}

/** One driver's days and trips. `shopOwnerId` set: only the work for that shop. */
async function getDriverHours(driverId, query = {}, { shopOwnerId = null } = {}) {
  const id = Number(driverId);
  if (!Number.isInteger(id) || id <= 0) throw new ValidationError('Invalid driver id');
  const driver = await models.users.findByPk(id, { attributes: ['id', 'firstName', 'lastName', 'image', 'employeeOff'], paranoid: false });
  // A shop opens its own people, and somebody who left but has driven for it.
  const own = !shopOwnerId || id === shopOwnerId || Number(driver?.employeeOff) === shopOwnerId
    || (driver && (await models.driverTrip.count({ where: { driverId: id, shopOwnerId } })
      || await models.driverShift.count({ where: { driverId: id, shopOwnerId } })) > 0);
  if (!driver || !own) throw new NotFoundError('Driver not found');
  const timeZone = await zoneOfShop(shopOwnerId || driver.employeeOff || id);
  const range = rangeOf(query, timeZone);
  const owner = shopOwnerId || driver.employeeOff || id;
  const [trips, { shifts, track }, shop, openJobs, assignments] = await Promise.all([
    tripsOf(range, { driverId: id, shopOwnerId, details: true }),
    shiftsOf(range, { driverId: id, shopOwnerId, details: true }),
    shiftService.shopOf(owner),
    openJobsOf(owner),
    assignmentsOf(id, range, timeZone, owner),
  ]);
  const [live, changes] = await Promise.all([
    shiftService.liveOf([id], { shopOwnerId }), shiftService.changesOf(shifts.map((s) => s.id)),
  ]);
  const summary = summarise(trips, { ...range, timeZone, shifts, parts: track, shop: shop.position });
  for (const s of summary.days.flatMap((d) => d.shifts)) s.changes = changes.get(s.id) || [];
  return {
    driver: { id, name: nameOf(driver), image: driver.image || null, isOwner: !driver.employeeOff },
    openJobs: openJobs(id),
    assignments,
    live: live.get(id) || null,
    ...summary,
  };
}

const TEAM_KEYS = ['paidSeconds', 'breakSeconds', 'workedSeconds', 'unconfirmedSeconds', 'pickups', 'deliveries', 'trips', 'failed', 'toCheck'];

function groupByDriver(trips) {
  const by = new Map();
  for (const t of trips) by.set(t.driverId, [...(by.get(t.driverId) || []), t]);
  return by;
}

const addUp = (drivers) => Object.fromEntries(TEAM_KEYS.map((k) => [k, drivers.reduce((n, d) => n + d.totals[k], 0)]));

/** Everyone at a shop who drives, with the totals only. Staff without trips are listed at 0. */
async function getShopHours(shopOwnerId, query = {}) {
  const owner = Number(shopOwnerId);
  const timeZone = await zoneOfShop(owner);
  const range = rangeOf(query, timeZone);
  const [trips, { shifts }, staff, openJobs] = await Promise.all([
    tripsOf(range, { shopOwnerId: owner }),
    shiftsOf(range, { shopOwnerId: owner }),
    models.users.findAll({ where: { employeeOff: owner, status: true }, attributes: ['id'] }),
    openJobsOf(owner),
  ]);
  const by = groupByDriver(trips);
  const shiftsBy = groupByDriver(shifts);
  const ids = [...new Set([...by.keys(), ...shiftsBy.keys(), ...staff.map((u) => u.id)])];
  const people = ids.length
    ? await models.users.findAll({ where: { id: { [Op.in]: ids } }, attributes: ['id', 'firstName', 'lastName', 'image', 'employeeOff'], paranoid: false })
    : [];
  const live = await shiftService.liveOf(ids, { shopOwnerId: owner });
  const drivers = people.map((u) => {
    const { totals, running, onShift } = summarise(by.get(u.id) || [], { ...range, timeZone, shifts: shiftsBy.get(u.id) });
    return { driverId: u.id, name: nameOf(u), image: u.image || null, isOwner: u.id === owner, running, onShift, live: live.get(u.id) || null, openJobs: openJobs(u.id), totals };
  }).sort((a, b) => b.totals.paidSeconds - a.totals.paidSeconds || a.name.localeCompare(b.name));
  return { ...range, timeZone, totals: addUp(drivers), drivers };
}

/** Admin → Reports → Driver hours. */
async function getHoursReport(rawFilters = {}) {
  const { parseFilters, paginate, envelope } = require('../Admin/reportQuery');
  const filters = parseFilters(rawFilters);
  const { page, limit, offset } = paginate(filters);
  const today = moment.tz(DEFAULT_ZONE);
  const day = (m) => m.format('YYYY-MM-DD');
  const range = rangeOf({
    today: { from: day(today), to: day(today) },
    this_week: { from: day(today.clone().subtract(6, 'days')), to: day(today) },
    this_month: { from: day(today.clone().startOf('month')), to: day(today) },
    custom: { from: filters.startDate, to: filters.endDate },
    all: { from: day(today.clone().subtract(MAX_RANGE_DAYS - 1, 'days')), to: day(today) },
  }[filters.period]);
  const only = { shopAddressId: filters.shopId, zoneId: filters.zoneId };
  const [trips, { shifts }] = await Promise.all([tripsOf(range, only), shiftsOf(range, only)]);
  const by = groupByDriver(trips);
  const shiftsBy = groupByDriver(shifts);
  const ids = [...new Set([...by.keys(), ...shiftsBy.keys()])];
  const people = ids.length
    ? await select(
      `SELECT u.id, u.firstName, u.lastName, u.email, u.employeeOff, s.shopName
         FROM users u LEFT JOIN bussinessInformations s ON s.id = (
           SELECT MIN(x.id) FROM bussinessInformations x WHERE x.agentId = COALESCE(u.employeeOff, u.id) AND x.deletedAt IS NULL)
        WHERE u.id IN (:ids)`,
      { ids }
    )
    : [];
  const zones = new Map();
  const rows = [];
  for (const u of people) {
    const shop = u.employeeOff || u.id;
    if (!zones.has(shop)) zones.set(shop, await zoneOfShop(shop));
    const { totals, running, onShift } = summarise(by.get(u.id) || [], { ...range, timeZone: zones.get(shop), shifts: shiftsBy.get(u.id) });
    if (!totals.trips && !totals.shifts && !totals.paidSeconds && !totals.unconfirmedSeconds) continue;
    rows.push({ driverId: u.id, driverName: nameOf(u), email: u.email, shopName: u.shopName || null, isOwner: !u.employeeOff, running, onShift, totals });
  }
  const live = await shiftService.liveOf(rows.filter((r) => r.onShift).map((r) => r.driverId));
  for (const r of rows) r.live = live.get(r.driverId) || null;
  const search = filters.search.toLowerCase();
  const found = rows
    .filter((r) => !search || [r.driverName, r.email, r.shopName].some((x) => String(x || '').toLowerCase().includes(search)))
    .sort((a, b) => b.totals.paidSeconds - a.totals.paidSeconds || a.driverId - b.driverId);
  return envelope({
    filters,
    data: found.slice(offset, offset + limit).map(({ totals, ...r }) => ({ ...r, ...totals })),
    total: found.length,
    page,
    limit,
    summary: { drivers: found.length, ...addUp(found), from: range.from, to: range.to },
  });
}

// ── Correcting ─────────────────────────────────────────────────────────────

/** An admin sets a trip's times (or confirms them). What it was before is kept. */
async function correctTrip(driverId, tripId, body, adminUserId) {
  let next;
  try {
    next = checkCorrection(body);
  } catch (err) {
    throw new ValidationError(err.message);
  }
  await models.sequelize.transaction(async (transaction) => {
    const trip = await models.driverTrip.findOne({
      where: { id: Number(tripId) || 0, driverId: Number(driverId) || 0 }, transaction, lock: transaction.LOCK.UPDATE,
    });
    if (!trip) throw new NotFoundError('Trip not found');
    await models.driverTripChange.create({
      tripId: trip.id, changedByUserId: adminUserId || null, reason: next.reason,
      beforeStartedAt: trip.startedAt, beforeEndedAt: trip.endedAt, afterStartedAt: next.startedAt, afterEndedAt: next.endedAt,
    }, { transaction });
    await trip.update({
      startedAt: next.startedAt, endedAt: next.endedAt, openKey: null,
      outcome: trip.outcome || OUTCOME.NOT_FINISHED,
      reviewedAt: new Date(), reviewedByUserId: adminUserId || null, reviewReason: next.reason,
    }, { transaction });
  });
  return { tripId: Number(tripId) };
}

module.exports = {
  noteBooking,
  watchBookings,
  sweep,
  startDriverHoursJob,
  getDriverHours,
  getShopHours,
  getHoursReport,
  correctTrip,
  rangeOf,
};
