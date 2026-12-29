'use strict';

/**
 * Drivers' shifts: start, break, end, where the driver was meanwhile, and what the shop or an admin
 * changes: the shop may start, pause, resume and end a shift now; an admin may also correct the times.
 * The rules are in utils/driverShift.js; driverHoursService adds shifts and jobs up.
 */

const { Op, QueryTypes } = require('sequelize');
const moment = require('moment-timezone');
const models = require('../../models');
const {
  MAX_SHIFT, MINUTE, HOUR, ms, follow, readBreaks, readShift, checkShift, breaksAfter, idleOf,
} = require('../../utils/driverShift');
const { lengthOf } = require('../../utils/intervals');
const { ValidationError, NotFoundError } = require('../../middlewares/universalErrorHandler');

const DAY = 24 * HOUR;
const REMIND_AFTER = 10 * HOUR;
/** A driver who has used shifts lately gets one started by their first job, if they forget. */
const USES_SHIFTS = 30 * DAY;
const MAX_POINTS = 500;
const DB_DATE = (n) => new Date(n);
const openKeyOf = (driverId) => String(driverId);
const pack = (breaks) => JSON.stringify(breaks.map((b) => ({
  startedAt: new Date(b.startedAt).toISOString(), endedAt: b.endedAt == null ? null : new Date(b.endedAt).toISOString(),
})));

const secondsOf = (list) => Math.round(lengthOf(list) / 1000);
const isoOf = (n) => (n == null ? null : new Date(n).toISOString());

/** The days that count as "today's work": a job left from yesterday too, but not one for next week. */
async function daysOf(ownerIds) {
  const { getCountryContextFromShopUserId } = require('../../utils/countryTimeZone');
  const { safeZone } = require('../../utils/driverHours');
  const out = new Map();
  await Promise.all([...new Set(ownerIds)].map(async (id) => {
    const zone = await getCountryContextFromShopUserId(id).then((c) => safeZone(c.ianaTimeZone)).catch(() => safeZone(null));
    const today = moment.tz(zone);
    out.set(id, { to: today.format('YYYY-MM-DD'), from: today.clone().subtract(1, 'day').format('YYYY-MM-DD') });
  }));
  return out;
}

/**
 * What the drivers of these open shifts have been doing: shift id -> { hasJobs, running, lastJobAt, idleSince, askAt }.
 * `hasJobs`: something to collect or deliver by today, or on the way now.
 */
async function workOf(shifts) {
  const out = new Map();
  if (!shifts.length) return out;
  const select = (sql, replacements) => models.sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
  const ids = [...new Set(shifts.map((s) => s.driverId))];
  const from = DB_DATE(Math.min(...shifts.map((s) => ms(s.startedAt))));
  const [days, trips, jobs, given] = await Promise.all([
    daysOf(shifts.map((s) => Number(s.shopOwnerId) || s.driverId)),
    models.driverTrip.findAll({
      where: { driverId: ids, [Op.or]: [{ openKey: { [Op.ne]: null } }, { endedAt: { [Op.gte]: from } }] },
      attributes: ['driverId', 'endedAt', 'openKey', 'outcome'], raw: true,
    }),
    select(
      `SELECT driverId, DATE_FORMAT(collectionDate, '%Y-%m-%d') AS day FROM bookings
        WHERE deletedAt IS NULL AND bookingStatusId BETWEEN 3 AND 7 AND driverId IN (:ids)
       UNION ALL
       SELECT deliveryDriverId, DATE_FORMAT(deliveryDate, '%Y-%m-%d') FROM bookings
        WHERE deletedAt IS NULL AND bookingStatusId BETWEEN 12 AND 15 AND deliveryDriverId IN (:ids)`,
      { ids }
    ),
    select(
      `SELECT toUserId AS driverId, MAX(createdAt) AS at FROM bookingAssignmentEvents
        WHERE toUserId IN (:ids) AND createdAt >= :from AND action NOT IN ('complete', 'unassign') GROUP BY toUserId`,
      { ids, from }
    ),
  ]);
  for (const s of shifts) {
    const start = ms(s.startedAt);
    const day = days.get(Number(s.shopOwnerId) || s.driverId);
    const mine = trips.filter((t) => t.driverId === s.driverId);
    const running = mine.some((t) => t.openKey != null);
    const ends = mine.filter((t) => t.openKey == null && t.outcome !== 'not_finished').map((t) => ms(t.endedAt)).filter((x) => x != null && x > start);
    const lastJobAt = ends.length ? Math.max(...ends) : null;
    const lastGivenAt = ms(given.find((g) => Number(g.driverId) === s.driverId)?.at);
    const hasJobs = running || jobs.some((j) => Number(j.driverId) === s.driverId && j.day >= day.from && j.day <= day.to);
    out.set(s.id, {
      hasJobs, running, lastJobAt,
      ...idleOf({ startedAt: start, breaks: readBreaks(s.breaks), hasJobs, lastJobAt, lastGivenAt, stillWorkingAt: ms(s.stillWorkingAt) }),
    });
  }
  return out;
}

/** "It ended with the last job": when that was and what is paid then; null while a job runs. */
function lastJobOf(shift, work) {
  if (!work || work.running || work.lastJobAt == null) return null;
  return { at: isoOf(work.lastJobAt), paidSeconds: secondsOf(readShift({ ...shift, endedAt: DB_DATE(work.lastJobAt) }, work.lastJobAt).paid) };
}

const plain = (shift) => (shift.get ? shift.get({ plain: true }) : shift);

/** The running shifts of these drivers, for the shop and the admin: driver id -> what goes on now. */
async function liveOf(driverIds, { shopOwnerId = null } = {}) {
  if (!driverIds.length) return new Map();
  const rows = (await models.driverShift.findAll({
    where: { openKey: driverIds.map(openKeyOf), ...(shopOwnerId ? { shopOwnerId } : {}) },
  })).map(plain);
  const work = await workOf(rows);
  const now = Date.now();
  return new Map(rows.map((s) => {
    const read = readShift(s, now);
    const pause = read.breaks.find((b) => b.open);
    const w = work.get(s.id);
    return [s.driverId, {
      id: s.id, startedAt: isoOf(read.start), startedBy: s.startedBy, onBreakSince: pause ? isoOf(pause.start) : null,
      paidSeconds: secondsOf(read.paid), breakSeconds: secondsOf(read.away), onJob: w.running,
      idleSeconds: w.idleSince == null ? null : Math.max(0, Math.round((now - w.idleSince) / 1000)),
      stillWorkingAt: isoOf(ms(s.stillWorkingAt)), lastJob: lastJobOf(s, w),
    }];
  }));
}

/** What the driver's app shows. */
async function present(row) {
  if (!row || row.endedAt) return { shift: null, serverTime: new Date().toISOString() };
  const shift = plain(row);
  const work = (await workOf([shift])).get(shift.id);
  const now = Date.now();
  const read = readShift(shift, now);
  const pause = read.breaks.find((b) => b.open);
  return {
    serverTime: new Date(now).toISOString(),
    shift: {
      id: shift.id,
      startedAt: new Date(shift.startedAt).toISOString(),
      startedBy: shift.startedBy,
      onBreakSince: pause ? new Date(pause.start).toISOString() : null,
      // Seconds, so that the app does not depend on the phone's own clock.
      onBreakSeconds: pause ? Math.round((pause.end - pause.start) / 1000) : 0,
      breakSeconds: Math.round(lengthOf(read.away) / 1000),
      paidSeconds: secondsOf(read.paid),
      // No jobs for a while: the card asks "Still working?".
      askStillWorking: work.askAt != null && now >= work.askAt,
      lastJob: lastJobOf(shift, work),
    },
  };
}

const findOpen = (driverId, options = {}) => models.driverShift.findOne({ where: { openKey: openKeyOf(driverId) }, ...options });

async function shopOf(ownerId) {
  const a = await models.addressDb.findOne({
    where: { userId: ownerId, addressType: 'LaundaryShopAddress' }, order: [['id', 'ASC']], attributes: ['id', 'zoneId', 'lat', 'lng'],
  });
  return { shopAddressId: a?.id || null, zoneId: a?.zoneId || null, position: a ? { lat: a.lat, lng: a.lng } : null };
}

async function open(driverId, shopOwnerId, { at = Date.now(), startedBy = 'driver' } = {}) {
  const { shopAddressId, zoneId } = await shopOf(shopOwnerId);
  // A shift begins after the last one ended.
  const last = await models.driverShift.findOne({ where: { driverId, endedAt: { [Op.gt]: DB_DATE(at) } }, order: [['endedAt', 'DESC']] });
  try {
    return await models.driverShift.create({
      driverId, shopOwnerId, shopAddressId, zoneId, startedAt: DB_DATE(last ? ms(last.endedAt) : at), startedBy, openKey: openKeyOf(driverId),
    });
  } catch (err) {
    if (err.name !== 'SequelizeUniqueConstraintError') throw err;
    return findOpen(driverId); // pressed twice
  }
}

async function getShift(driverId) {
  return present(await findOpen(driverId));
}

async function startShift(driverId, shopOwnerId) {
  return present((await findOpen(driverId)) || (await open(driverId, shopOwnerId)));
}

/** Changes the open shift, one request at a time. */
async function changeOpen(driverId, change) {
  const row = await models.sequelize.transaction(async (transaction) => {
    const shift = await findOpen(driverId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!shift) throw new ValidationError('You are not on a shift. Start your shift first.');
    const next = change(shift, readBreaks(shift.breaks));
    if (next) await shift.update(next, { transaction });
    return shift;
  });
  return present(row);
}

const closeBreaks = (breaks, at) => breaks.map((b) => (b.endedAt == null ? { ...b, endedAt: Math.max(b.startedAt, at) } : b));

const startBreak = (driverId) => changeOpen(driverId, (shift, breaks) => (
  breaks.some((b) => b.endedAt == null) ? null : { breaks: pack([...breaks, { startedAt: Date.now(), endedAt: null }]) }
));

const endBreak = (driverId) => changeOpen(driverId, (shift, breaks) => (
  breaks.some((b) => b.endedAt == null) ? { breaks: pack(closeBreaks(breaks, Date.now())) } : null
));

const closing = (shift, breaks, at, endedBy) => ({
  endedAt: DB_DATE(at), endedBy, openKey: null, breaks: breaks.length ? pack(closeBreaks(breaks, at)) : shift.breaks,
});

/** When the shift ends: now, or with the last job (`last_job`), for a driver who forgot. */
async function endMoment(shift, when) {
  if (when == null || when === '' || when === 'now') return Date.now();
  if (when !== 'last_job') throw new ValidationError('Choose when the shift ended.');
  const work = (await workOf([plain(shift)])).get(shift.id);
  if (work.running) throw new ValidationError('A job is still on the way. Finish it first, or end the shift now.');
  if (work.lastJobAt == null) throw new ValidationError('There is no finished job in this shift.');
  return work.lastJobAt;
}

async function endShift(driverId, when) {
  const running = await findOpen(driverId);
  if (!running) return present(null); // pressed twice, or ended by the office
  const at = await endMoment(running, when);
  return changeOpen(driverId, (shift, breaks) => closing(shift, breaks, at, 'driver'));
}

/** The driver answers "Still working?" with yes. */
const stillWorking = (driverId) => changeOpen(driverId, () => ({ stillWorkingAt: new Date() }));

/** The driver set off to a customer: a break is over, and a forgotten shift begins. Never throws. */
async function noteSetOff(driverId, at = Date.now()) {
  try {
    const shift = await findOpen(driverId);
    if (shift) {
      if (readBreaks(shift.breaks).some((b) => b.endedAt == null)) {
        await changeOpen(driverId, (s, breaks) => ({ breaks: pack(closeBreaks(breaks, at)) }));
      }
      return;
    }
    const driver = await models.users.findByPk(driverId, { attributes: ['id', 'employeeOff'] });
    if (!driver?.employeeOff || Date.now() - at > HOUR) return;
    const uses = await models.driverShift.count({ where: { driverId, startedAt: { [Op.gte]: DB_DATE(at - USES_SHIFTS) } } });
    if (uses) await open(driverId, Number(driver.employeeOff), { at, startedBy: 'job' });
  } catch (err) {
    console.error(`[driverShift] driver=${driverId}:`, err.message);
  }
}

// ── Where the driver is ────────────────────────────────────────────────────

const insideAny = (at, breaks) => breaks.some((b) => at >= b.startedAt && at < (b.endedAt ?? Infinity));

/**
 * Positions from the app: { shiftId, sentAt, points: [{ lat, lng, at, acc }], expected: [{ bookingId, seconds }] }.
 * Also taken for a shift that has just ended: the phone may have been without a connection.
 */
async function addTrack(driverId, body = {}) {
  const points = Array.isArray(body.points) ? body.points.slice(-MAX_POINTS) : [];
  const now = Date.now();
  // A phone whose clock is wrong: its times are moved by the difference.
  const sent = ms(body.sentAt);
  const offBy = sent != null && Math.abs(now - sent) > MINUTE ? now - sent : 0;
  const open = await models.sequelize.transaction(async (transaction) => {
    const shift = await models.driverShift.findOne({
      where: { id: Number(body.shiftId) || 0, driverId }, transaction, lock: transaction.LOCK.UPDATE,
    });
    if (!shift || (shift.endedAt && now - ms(shift.endedAt) > DAY)) return false;
    const breaks = readBreaks(shift.breaks);
    const from = ms(shift.startedAt);
    const to = Math.min(now + MINUTE, ms(shift.endedAt) ?? Infinity);
    const fresh = points
      .map((p) => ({ ...p, at: ms(p?.at) == null ? null : ms(p.at) + offBy }))
      .filter((p) => p.at != null && p.at >= from && p.at <= to && !insideAny(p.at, breaks));
    if (!fresh.length) return !shift.endedAt;
    let before = null;
    try { before = shift.trackState ? JSON.parse(shift.trackState) : null; } catch { before = null; }
    const { state, closed } = follow(before, fresh);
    const save = async (part) => {
      const row = {
        kind: part.kind, startedAt: DB_DATE(part.startedAt), endedAt: DB_DATE(part.endedAt), metres: part.metres || 0,
        lat: part.lat ?? null, lng: part.lng ?? null,
      };
      const real = part.endedAt > part.startedAt;
      if (part.id) {
        const where = { id: part.id, driverId };
        if (real) await models.driverTrackPart.update(row, { where, transaction });
        else await models.driverTrackPart.destroy({ where, transaction });
        return part.id;
      }
      return real ? (await models.driverTrackPart.create({ ...row, driverId, shiftId: shift.id }, { transaction })).id : null;
    };
    for (const part of closed) await save(part);
    if (state) state.open.id = await save(state.open);
    await shift.update({ trackState: state ? JSON.stringify(state) : null }, { transaction });
    return !shift.endedAt;
  });
  for (const e of Array.isArray(body.expected) ? body.expected.slice(0, 50) : []) {
    const seconds = Math.round(Number(e?.seconds));
    if (!(seconds > 0 && seconds < 6 * 3600) || !Number(e?.bookingId)) continue;
    // The first answer: the drive as it was when they set off.
    await models.driverTrip.update(
      { expectedSeconds: seconds },
      { where: { bookingId: Number(e.bookingId), driverId, openKey: { [Op.ne]: null }, expectedSeconds: null, arrivedAt: null } }
    );
  }
  return { open };
}

// ── Idle and forgotten shifts ───────────────────────────────────────────────────────

/** The last moment the driver was seen working. */
async function lastSeen(shift) {
  const from = ms(shift.startedAt);
  const [part, trips] = await Promise.all([
    models.driverTrackPart.max('endedAt', { where: { shiftId: shift.id } }),
    models.driverTrip.findAll({
      where: { driverId: shift.driverId, [Op.or]: [{ startedAt: { [Op.gte]: shift.startedAt } }, { endedAt: { [Op.gte]: shift.startedAt } }] },
      attributes: ['startedAt', 'arrivedAt', 'customerDoneAt', 'endedAt', 'outcome'],
    }),
  ]);
  const breaks = readBreaks(shift.breaks);
  const marks = [
    ms(part), ...breaks.flatMap((b) => [b.startedAt, b.endedAt]),
    ...trips.flatMap((t) => [t.startedAt, t.arrivedAt, t.customerDoneAt, t.outcome === 'not_finished' ? null : t.endedAt].map(ms)),
  ].filter((x) => x != null && x >= from && x <= from + MAX_SHIFT);
  return Math.max(from, ...marks);
}

/** Asks drivers without jobs once whether they still work. The shift itself goes on: only they know. */
async function askIdle({ now, send }) {
  const open = (await models.driverShift.findAll({
    where: { openKey: { [Op.ne]: null }, startedAt: { [Op.lte]: DB_DATE(now - 30 * MINUTE), [Op.gt]: DB_DATE(now - MAX_SHIFT) } },
  })).map(plain);
  const work = await workOf(open);
  for (const shift of open) {
    const { askAt } = work.get(shift.id);
    if (askAt == null || now < askAt || ms(shift.idleAskedAt) >= askAt) continue;
    // One server process asks; `idleAskedAt` is what it was when read.
    const [mine] = await models.driverShift.update({ idleAskedAt: DB_DATE(now) }, { where: { id: shift.id, idleAskedAt: shift.idleAskedAt, endedAt: null } });
    if (!mine) continue;
    send(shift.driverId, 'Still working?', 'You have no jobs right now. If you have finished, open the app and end your shift.', { type: 'driver_shift' });
    await tellShopIdle(shift, now - work.get(shift.id).idleSince, send).catch((err) => console.error('[driverShift] shop:', err.message));
  }
}

/** The shop can end or pause the shift itself: the owner, and managers who may (as `controlShift`'s route asks). */
async function tellShopIdle(shift, idle, send) {
  const owner = Number(shift.shopOwnerId);
  const { getEffectiveShopCapabilities } = require('../../utils/shopAgentContext');
  const [driver, staff] = await Promise.all([
    models.users.findByPk(shift.driverId, { attributes: ['id', 'firstName', 'lastName'] }),
    models.users.findAll({ where: { employeeOff: owner, status: true }, attributes: ['id', 'employeeOff', 'classifiedAsId', 'roleId'] }),
  ]);
  const may = await Promise.all(staff.map(async (u) => {
    const caps = await getEffectiveShopCapabilities(u);
    return u.id !== shift.driverId && caps.canAssignStaff && caps.canViewStaffActivity ? u.id : null;
  }));
  const name = [driver?.firstName, driver?.lastName].filter(Boolean).join(' ') || 'A driver';
  const minutes = Math.floor(idle / MINUTE);
  const time = minutes < 60 ? `${minutes} minutes` : hoursAndMinutes(minutes * 60);
  for (const id of [owner, ...may]) {
    if (id) send(id, `${name} has no jobs`, `No jobs for ${time}, but the shift is still running. Tap to end or pause it.`, { type: 'driver_idle', driverId: String(shift.driverId), driverName: name });
  }
}

/** Tells the driver; a push that fails changes nothing. */
const pusher = (sendNotification) => (...args) => {
  const send = sendNotification || require('../../utils/notification').sendNotification;
  Promise.resolve().then(() => send(...args)).catch((err) => console.error('[driverShift] push:', err.message));
};

async function sweepShifts({ now = Date.now(), sendNotification = null } = {}) {
  const send = pusher(sendNotification);
  await askIdle({ now, send }).catch((err) => console.error('[driverShift] idle:', err.message));
  const open = await models.driverShift.findAll({ where: { openKey: { [Op.ne]: null }, startedAt: { [Op.lte]: DB_DATE(now - REMIND_AFTER) } } });
  for (const shift of open) {
    if (now - ms(shift.startedAt) >= MAX_SHIFT) {
      const end = await lastSeen(shift);
      const breaks = readBreaks(shift.breaks);
      await models.driverShift.update(
        { endedAt: DB_DATE(end), endedBy: 'server', openKey: null, breaks: breaks.length ? pack(closeBreaks(breaks, end)) : shift.breaks },
        { where: { id: shift.id, endedAt: null } }
      );
    } else if (!shift.remindedAt) {
      const [mine] = await models.driverShift.update({ remindedAt: DB_DATE(now) }, { where: { id: shift.id, remindedAt: null, endedAt: null } });
      if (!mine) continue;
      send(shift.driverId, 'Are you still working?', 'Your shift has been running for 10 hours. If you have finished, open the app and tap “End shift”.', { type: 'driver_shift' });
    }
  }
}

// ── The shop and the office ────────────────────────────────────────────────

const hoursAndMinutes = (s) => `${Math.floor(s / 3600)}h ${String(Math.floor(s / 60) % 60).padStart(2, '0')}m`;

const TOLD = {
  start: ['Your shift has started', (by) => `${by} started your shift.`],
  pause: ['You are on a break', (by) => `${by} paused your shift. The break is not paid.`],
  resume: ['Your break is over', (by) => `${by} resumed your shift.`],
  end: ['Your shift has ended', (by, paid) => `${by} ended your shift. Paid time: ${hoursAndMinutes(paid)}.`],
};

/**
 * The shop (`role: 'shop'`, its own staff only) or an admin starts, pauses, resumes or ends a driver's shift.
 * Every change is kept with who did it, and the driver is told. Pressed twice: nothing more happens.
 */
async function controlShift(driverId, body, { role, userId, shopOwnerId = null, sendNotification = null }) {
  const { action, when } = body || {};
  if (!Object.hasOwn(TOLD, String(action))) throw new ValidationError('Choose start, pause, resume or end.');
  const reason = String(body.reason ?? '').trim();
  if (reason.length > 300) throw new ValidationError('Keep the reason under 300 characters.');
  const id = Number(driverId) || 0;
  const driver = await models.users.findByPk(id, { attributes: ['id', 'employeeOff', 'classifiedAsId', 'roleId', 'status'] });
  const owner = Number(driver?.employeeOff) || null;
  if (!driver || (shopOwnerId && owner !== shopOwnerId && id !== shopOwnerId)) throw new NotFoundError('Driver not found');
  if (!owner) throw new ValidationError('Only shop staff have shifts. A shop owner is not paid by the hour.');

  const running = await findOpen(id);
  if (running && shopOwnerId && Number(running.shopOwnerId) !== shopOwnerId) throw new NotFoundError('Driver not found');
  if (action === 'start' && !running) {
    const { getEffectiveShopCapabilities } = require('../../utils/shopAgentContext');
    if (!driver.status) throw new ValidationError('This person is blocked, so a shift cannot be started.');
    if (!(await getEffectiveShopCapabilities(driver)).canRunAssignedJobs) throw new ValidationError('This person does not do pickups or deliveries.');
  }
  if (action !== 'start' && !running) {
    if (action === 'end') return { changed: false };
    throw new ValidationError('The driver is not on a shift. Start the shift first.');
  }
  const endAt = action === 'end' ? await endMoment(running, when) : null;
  const opened = action === 'start' && !running ? await open(id, owner, { startedBy: role }) : null;

  const done = await models.sequelize.transaction(async (transaction) => {
    const shift = await findOpen(id, { transaction, lock: transaction.LOCK.UPDATE });
    if (!shift) return null; // ended meanwhile
    const before = { beforeStartedAt: shift.startedAt, beforeEndedAt: shift.endedAt, beforeBreaks: shift.breaks };
    const breaks = readBreaks(shift.breaks);
    const onBreak = breaks.some((b) => b.endedAt == null);
    const now = Date.now();
    let next = null;
    if (action === 'pause' && !onBreak) next = { breaks: pack([...breaks, { startedAt: now, endedAt: null }]) };
    if (action === 'resume' && onBreak) next = { breaks: pack(closeBreaks(breaks, now)) };
    if (action === 'end') next = closing(shift, breaks, Math.max(ms(shift.startedAt), endAt), role);
    // Started by this press, or by one at the same moment that has written it down already.
    const started = opened && opened.startedBy === role
      && !(await models.driverShiftChange.count({ where: { shiftId: shift.id, action: 'start' }, transaction }));
    if (!next && !started) return null;
    if (next) await shift.update(next, { transaction });
    await models.driverShiftChange.create({
      shiftId: shift.id, changedByUserId: userId || null, changedByRole: role, action, reason, ...(opened ? {} : before),
      afterStartedAt: shift.startedAt, afterEndedAt: shift.endedAt, afterBreaks: shift.breaks,
    }, { transaction });
    return plain(shift);
  });
  if (!done) return { changed: false };
  const [title, text] = TOLD[action];
  const paid = secondsOf(readShift(done, Date.now()).paid);
  pusher(sendNotification)(id, title, text(role === 'admin' ? 'The office' : 'Your shop', paid) + (reason ? ` Reason: ${reason}` : ''), { type: 'driver_shift' });
  return { changed: true };
}

/** An admin removes a shift that should not be there. What it was is kept. */
async function removeShift(driverId, shiftId, body, adminUserId) {
  const reason = String(body?.reason ?? '').trim();
  if (reason.length < 3) throw new ValidationError('Write why the shift is deleted.');
  if (reason.length > 300) throw new ValidationError('Keep the reason under 300 characters.');
  await models.sequelize.transaction(async (transaction) => {
    const shift = await models.driverShift.findOne({
      where: { id: Number(shiftId) || 0, driverId: Number(driverId) || 0 }, transaction, lock: transaction.LOCK.UPDATE,
    });
    if (!shift) throw new NotFoundError('Shift not found');
    await models.driverShiftChange.create({
      shiftId: shift.id, changedByUserId: adminUserId || null, changedByRole: 'admin', action: 'delete', reason,
      beforeStartedAt: shift.startedAt, beforeEndedAt: shift.endedAt, beforeBreaks: shift.breaks,
    }, { transaction });
    await shift.destroy({ transaction });
  });
  return { shiftId: Number(shiftId) };
}

/** What the shop and the office did to these shifts: shift id -> list, first change first. */
async function changesOf(shiftIds) {
  if (!shiftIds.length) return new Map();
  const rows = await models.sequelize.query(
    `SELECT c.shiftId, c.action, c.changedByRole AS role, c.reason, c.createdAt AS at,
            TRIM(CONCAT(COALESCE(u.firstName, ''), ' ', COALESCE(u.lastName, ''))) AS name
       FROM driver_shift_changes c LEFT JOIN users u ON u.id = c.changedByUserId
      WHERE c.shiftId IN (:shiftIds) ORDER BY c.id`,
    { replacements: { shiftIds }, type: QueryTypes.SELECT }
  );
  const out = new Map();
  for (const { shiftId, ...r } of rows) {
    const change = { ...r, action: r.action || 'fix', role: r.role || 'admin', name: r.name || null, at: isoOf(ms(r.at)) };
    out.set(shiftId, [...(out.get(shiftId) || []), change]);
  }
  return out;
}

/** An admin corrects a shift, or adds a forgotten one (no `shiftId`). */
async function saveShift(driverId, shiftId, body, adminUserId) {
  let next;
  try {
    next = checkShift(body);
  } catch (err) {
    throw new ValidationError(err.message);
  }
  const id = Number(driverId) || 0;
  const driver = await models.users.findByPk(id, { attributes: ['id', 'employeeOff'], paranoid: false });
  if (!driver) throw new NotFoundError('Driver not found');
  return models.sequelize.transaction(async (transaction) => {
    // One writer per driver, so two shifts cannot be saved over each other.
    await models.users.findByPk(id, { attributes: ['id'], transaction, lock: transaction.LOCK.UPDATE, paranoid: false });
    const shift = shiftId == null ? null : await models.driverShift.findOne({ where: { id: Number(shiftId) || 0, driverId: id }, transaction, lock: transaction.LOCK.UPDATE });
    if (shiftId != null && !shift) throw new NotFoundError('Shift not found');
    const clash = await models.driverShift.findOne({
      where: {
        driverId: id, ...(shift ? { id: { [Op.ne]: shift.id } } : {}),
        startedAt: { [Op.lt]: next.endedAt }, [Op.or]: [{ endedAt: null }, { endedAt: { [Op.gt]: next.startedAt } }],
      },
      transaction,
    });
    if (clash) throw new ValidationError('The driver already has a shift at that time.');
    const breaks = breaksAfter(readBreaks(shift?.breaks), next);
    const values = {
      startedAt: next.startedAt, endedAt: next.endedAt, breaks: breaks.length ? pack(breaks) : null, openKey: null,
      reviewedAt: new Date(), reviewedByUserId: adminUserId || null, reviewReason: next.reason,
    };
    const before = shift && { beforeStartedAt: shift.startedAt, beforeEndedAt: shift.endedAt, beforeBreaks: shift.breaks };
    let saved = shift;
    if (shift) {
      await shift.update({ ...values, endedBy: shift.endedAt ? shift.endedBy : 'admin' }, { transaction });
    } else {
      const owner = Number(driver.employeeOff || id);
      const { shopAddressId, zoneId } = await shopOf(owner);
      saved = await models.driverShift.create({ ...values, driverId: id, shopOwnerId: owner, shopAddressId, zoneId, startedBy: 'admin', endedBy: 'admin' }, { transaction });
    }
    await models.driverShiftChange.create({
      shiftId: saved.id, changedByUserId: adminUserId || null, changedByRole: 'admin', action: shift ? 'fix' : 'add', reason: next.reason, ...before,
      afterStartedAt: values.startedAt, afterEndedAt: values.endedAt, afterBreaks: values.breaks,
    }, { transaction });
    return { shiftId: saved.id };
  });
}

module.exports = {
  getShift, startShift, startBreak, endBreak, endShift, noteSetOff, addTrack, sweepShifts, saveShift, shopOf,
  stillWorking, controlShift, removeShift, liveOf, changesOf,
};
