'use strict';

/**
 * Drivers' shifts: start, break, end, where the driver was meanwhile, and an admin's corrections.
 * The rules are in utils/driverShift.js; driverHoursService adds shifts and jobs up.
 */

const { Op } = require('sequelize');
const models = require('../../models');
const {
  MAX_SHIFT, MINUTE, HOUR, ms, follow, readBreaks, readShift, checkShift, breaksAfter,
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

/** What the app shows. */
function present(shift) {
  if (!shift || shift.endedAt) return { shift: null, serverTime: new Date().toISOString() };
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
      paidSeconds: Math.round(lengthOf(read.paid) / 1000),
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

async function endShift(driverId) {
  if (!(await findOpen(driverId))) return present(null); // pressed twice, or ended by the office
  return changeOpen(driverId, (shift, breaks) => {
    const now = Date.now();
    return { endedAt: DB_DATE(now), endedBy: 'driver', openKey: null, breaks: breaks.length ? pack(closeBreaks(breaks, now)) : shift.breaks };
  });
}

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

// ── Forgotten shifts ───────────────────────────────────────────────────────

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

async function sweepShifts({ now = Date.now(), sendNotification = null } = {}) {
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
      const send = sendNotification || require('../../utils/notification').sendNotification;
      Promise.resolve(send(shift.driverId, 'Are you still working?', 'Your shift has been running for 10 hours. If you have finished, open the app and tap “End shift”.', { type: 'driver_shift' }))
        .catch((err) => console.error('[driverShift] reminder:', err.message));
    }
  }
}

// ── The office ─────────────────────────────────────────────────────────────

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
      shiftId: saved.id, changedByUserId: adminUserId || null, reason: next.reason, ...before,
      afterStartedAt: values.startedAt, afterEndedAt: values.endedAt, afterBreaks: values.breaks,
    }, { transaction });
    return { shiftId: saved.id };
  });
}

module.exports = {
  getShift, startShift, startBreak, endBreak, endShift, noteSetOff, addTrack, sweepShifts, saveShift, shopOf,
};
