'use strict';

/**
 * A driver's time on collections and deliveries. Pure functions; the rows are written and read
 * in services/shared/driverHoursService.js.
 *
 * A trip is one leg of one order done by one driver: from "I'm on the way" until the delivery is
 * handed over, or until the collected laundry is at the shop. Two trips at the same moment are
 * one stretch of work: time is counted once however many orders are in the van.
 *
 * A driver taps something at every stop. A stretch longer than UNCONFIRMED_AFTER without any tap
 * is most likely a trip nobody closed, so it is not counted until an admin has looked at it; the
 * rest of the same trip still is.
 */

const moment = require('moment-timezone');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const UNCONFIRMED_AFTER = 2 * HOUR;
/** Longest time an admin may give one trip. */
const MAX_TRIP = 16 * HOUR;
/** A trip nobody closed for this long is closed by the server. */
const GIVE_UP_AFTER = 24 * HOUR;
const DEFAULT_ZONE = 'Europe/London';

const OUTCOME = Object.freeze({
  COMPLETED: 'completed',
  FAILED: 'failed', // the customer was not there, or a problem at the door
  CANCELLED: 'cancelled', // the order was cancelled or refunded on the way
  REASSIGNED: 'reassigned', // given to another driver
  STOPPED: 'stopped', // the order went back to waiting
  NOT_FINISHED: 'not_finished', // never closed by anybody
});

const STEP = Object.freeze({ GOING: 1, THERE: 2, LEFT: 3 });
const TRIP_STEP = Object.freeze({
  4: { leg: 'pickup', step: STEP.GOING },
  5: { leg: 'pickup', step: STEP.THERE },
  6: { leg: 'pickup', step: STEP.LEFT },
  7: { leg: 'pickup', step: STEP.LEFT }, // laundry collected, on the way to the shop
  13: { leg: 'delivery', step: STEP.GOING },
  14: { leg: 'delivery', step: STEP.THERE },
});
const CANCELLED_STATUSES = [19, 21];

const ms = (v) => {
  if (v == null || v === '') return null;
  const n = v instanceof Date ? v.getTime() : typeof v === 'number' ? v : new Date(v).getTime();
  return Number.isFinite(n) ? n : null;
};

const tripStep = (statusId) => TRIP_STEP[Number(statusId)] || null;

/** Why a trip on `leg` is over, now that its order has `statusId`. */
function outcomeOf(leg, statusId, { failed = false } = {}) {
  const s = Number(statusId);
  const cancelled = CANCELLED_STATUSES.includes(s);
  if (leg === 'pickup' ? s >= 8 && !cancelled : s === 16 || s === 17) return OUTCOME.COMPLETED;
  if (failed || (leg === 'delivery' && s === 15)) return OUTCOME.FAILED;
  return cancelled ? OUTCOME.CANCELLED : OUTCOME.STOPPED;
}

/**
 * What a change of an order means for its trip.
 * @param {object|null} open the order's open trip
 * @param {{ statusId, at, driverId, failed }} event `driverId`: who does this leg now
 * @returns {{ close?: object, change?: object, start?: object }}
 */
function applyEvent(open, { statusId, at, driverId, failed = false }) {
  const now = ms(at);
  const step = tripStep(statusId);
  const out = {};
  let current = open;
  if (open) {
    // The clock of a trip never runs backwards.
    const end = Math.max(now, ms(open.startedAt) ?? now);
    const sameLeg = step?.leg === open.leg;
    if (!sameLeg) {
      out.close = { endedAt: end, outcome: outcomeOf(open.leg, statusId, { failed }) };
      if (out.close.outcome === OUTCOME.COMPLETED && !open.customerDoneAt) out.close.customerDoneAt = end;
      current = null;
    } else if (driverId && Number(driverId) !== Number(open.driverId)) {
      out.close = { endedAt: end, outcome: OUTCOME.REASSIGNED };
      current = null;
    }
  }
  if (!step) return out;
  if (!current) {
    if (!driverId) return out;
    out.start = {
      driverId: Number(driverId),
      leg: step.leg,
      startedAt: now,
      arrivedAt: step.step === STEP.THERE ? now : null,
      customerDoneAt: step.step === STEP.LEFT ? now : null,
    };
    return out;
  }
  const change = {};
  if (step.step === STEP.THERE && !current.arrivedAt) change.arrivedAt = now;
  if (step.step === STEP.LEFT && !current.customerDoneAt) change.customerDoneAt = now;
  // "Arrived" was a mistake: the driver is on the road again.
  if (step.step === STEP.GOING && current.arrivedAt) change.arrivedAt = null;
  if (Object.keys(change).length) out.change = change;
  return out;
}

/** The finished trips an order's history tells of (for the time before trips were recorded). */
function tripsFromHistory(rows, { driverOf }) {
  const trips = [];
  let open = null;
  const sorted = [...rows].sort((a, b) => ms(a.at) - ms(b.at) || a.id - b.id);
  for (const row of sorted) {
    const leg = tripStep(row.statusId)?.leg;
    const next = applyEvent(open, { ...row, driverId: open && open.leg === leg ? open.driverId : leg && driverOf(leg, row) });
    if (next.close) {
      trips.push({ ...open, ...next.close });
      open = null;
    }
    if (next.start) open = next.start;
    if (next.change) open = { ...open, ...next.change };
  }
  return trips;
}

// ── Adding up ──────────────────────────────────────────────────────────────

/** Overlapping stretches joined; [[from, to]] in order. */
function union(list) {
  const out = [];
  for (const [from, to] of [...list].filter(([a, b]) => b > a).sort((a, b) => a[0] - b[0])) {
    const last = out[out.length - 1];
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

/** The part of `list` not covered by `minus` (both from union). */
function subtract(list, minus) {
  let rest = list.map((x) => [...x]);
  for (const [a, b] of minus) {
    rest = rest.flatMap(([from, to]) => {
      if (b <= from || a >= to) return [[from, to]];
      return [[from, a], [b, to]].filter(([x, y]) => y > x);
    });
  }
  return rest;
}

const clip = (list, from, to) => list
  .map(([a, b]) => [Math.max(a, from), Math.min(b, to)])
  .filter(([a, b]) => b > a);
const lengthOf = (list) => list.reduce((sum, [a, b]) => sum + (b - a), 0);
/** Whole seconds; adding days up gives the total because days are rounded first. */
const seconds = (list) => Math.round(lengthOf(list) / 1000);
const between = (a, b) => (a != null && b != null && b >= a ? Math.round((b - a) / 1000) : null);

function normalise(trip, now) {
  const start = ms(trip.startedAt);
  const ended = ms(trip.endedAt);
  const inside = (v) => {
    const t = ms(v);
    return t != null && start != null && t >= start && (ended == null || t <= ended) ? t : null;
  };
  return {
    row: trip,
    start,
    ended,
    end: ended ?? Math.max(now, start ?? now),
    arrived: inside(trip.arrivedAt),
    done: inside(trip.customerDoneAt),
    reviewed: ms(trip.reviewedAt) != null,
  };
}

/** Splits one trip into the time that counts and the time nobody can vouch for. */
function splitTrip(t, taps) {
  if (t.start == null || t.end <= t.start) return { sure: [], unsure: [] };
  if (t.reviewed && t.ended != null) return { sure: [[t.start, t.end]], unsure: [] };
  const marks = [t.start, ...taps.filter((x) => x > t.start && x < t.end), t.end];
  const sure = [];
  const unsure = [];
  for (let i = 1; i < marks.length; i += 1) {
    const part = [marks[i - 1], marks[i]];
    (part[1] - part[0] > UNCONFIRMED_AFTER ? unsure : sure).push(part);
  }
  return { sure: union(sure), unsure: union(unsure) };
}

function dayBounds(date, timeZone) {
  const start = moment.tz(date, 'YYYY-MM-DD', timeZone);
  return [start.valueOf(), start.clone().add(1, 'day').valueOf()];
}

function datesBetween(from, to) {
  const out = [];
  const last = moment.utc(to);
  for (let d = moment.utc(from); !d.isAfter(last); d.add(1, 'day')) out.push(d.format('YYYY-MM-DD'));
  return out;
}

const safeZone = (tz) => (tz && moment.tz.zone(tz) ? tz : DEFAULT_ZONE);

/**
 * One driver's hours, day by day on the shop's own clock.
 * @param {object[]} trips every trip of the driver that touches the range (extra ones do no harm)
 * @param {{ from: string, to: string, timeZone?: string, now?: number }} options dates, both included
 */
function summarise(trips, { from, to, timeZone, now = Date.now() }) {
  const zone = safeZone(timeZone);
  const all = trips.map((t) => normalise(t, now));
  const taps = [...new Set(all.flatMap((t) => [t.start, t.arrived, t.done, t.ended]).filter((x) => x != null))]
    .sort((a, b) => a - b);
  for (const t of all) Object.assign(t, splitTrip(t, taps));

  const sure = union(all.flatMap((t) => t.sure));
  const unsure = subtract(union(all.flatMap((t) => t.unsure)), sure);
  const rangeStart = dayBounds(from, zone)[0];
  const rangeEnd = dayBounds(to, zone)[1];

  const present = (t) => {
    const { row } = t;
    const total = t.start == null ? 0 : seconds(clip([...t.sure, ...t.unsure], t.start, t.end));
    const unconfirmed = seconds(t.unsure);
    let check = null;
    if (!t.reviewed) {
      if (t.start == null) check = 'no_start';
      else if (row.outcome === OUTCOME.NOT_FINISHED) check = 'not_finished';
      else if (unconfirmed > 0) check = t.ended == null ? 'still_open' : 'long_gap';
    }
    return {
      id: row.id,
      bookingId: row.bookingId,
      orderTrackId: row.orderTrackId || null,
      customerName: row.customerName || null,
      postcode: row.postcode || null,
      leg: row.leg,
      outcome: t.ended == null ? 'running' : row.outcome,
      startedAt: t.start == null ? null : new Date(t.start).toISOString(),
      arrivedAt: t.arrived == null ? null : new Date(t.arrived).toISOString(),
      customerDoneAt: t.done == null ? null : new Date(t.done).toISOString(),
      endedAt: t.ended == null ? null : new Date(t.ended).toISOString(),
      seconds: seconds(t.sure),
      unconfirmedSeconds: unconfirmed,
      totalSeconds: total,
      toCustomerSeconds: between(t.start, t.arrived),
      atCustomerSeconds: between(t.arrived, t.done),
      toShopSeconds: row.leg === 'pickup' ? between(t.done, t.ended) : null,
      sharedWithOthers: all.some((o) => o !== t && o.start != null && t.start != null && o.start < t.end && t.start < o.end),
      check,
      corrected: t.reviewed,
      correction: t.reviewed
        ? { at: new Date(ms(row.reviewedAt)).toISOString(), by: row.reviewedByName || null, reason: row.reviewReason || null }
        : null,
    };
  };

  const days = [];
  const shown = new Map();
  for (const date of datesBetween(from, to)) {
    const [a, b] = dayBounds(date, zone);
    const worked = clip(sure, a, b);
    // A trip is listed on the day it began (without a start: the day it ended).
    const listed = all.filter((t) => { const at = t.start ?? t.ended; return at != null && at >= a && at < b; });
    const open = clip(unsure, a, b);
    if (!worked.length && !listed.length && !open.length) continue;
    const list = listed.sort((x, y) => (y.start ?? y.ended) - (x.start ?? x.ended)).map(present);
    list.forEach((t) => shown.set(t, true));
    const first = worked[0]?.[0] ?? null;
    const last = worked[worked.length - 1]?.[1] ?? null;
    const workedSeconds = seconds(worked);
    const span = first == null ? 0 : Math.round((last - first) / 1000);
    days.push({
      date,
      workedSeconds,
      unconfirmedSeconds: seconds(open),
      firstStartAt: first == null ? null : new Date(first).toISOString(),
      lastFinishAt: last == null ? null : new Date(last).toISOString(),
      spanSeconds: span,
      betweenJobsSeconds: Math.max(0, span - workedSeconds),
      trips: list,
    });
  }
  const list = [...shown.keys()];
  const count = (test) => list.filter(test).length;
  const sum = (key) => days.reduce((n, d) => n + d[key], 0);
  const done = list.filter((t) => t.outcome === OUTCOME.COMPLETED && t.seconds > 0 && !t.check);
  const average = (leg) => {
    const legs = done.filter((t) => t.leg === leg);
    return legs.length ? Math.round(legs.reduce((n, t) => n + t.seconds, 0) / legs.length) : null;
  };
  return {
    from,
    to,
    timeZone: zone,
    totals: {
      workedSeconds: sum('workedSeconds'),
      unconfirmedSeconds: sum('unconfirmedSeconds'),
      spanSeconds: sum('spanSeconds'),
      betweenJobsSeconds: sum('betweenJobsSeconds'),
      daysWorked: days.filter((d) => d.workedSeconds > 0).length,
      trips: list.length,
      pickups: count((t) => t.leg === 'pickup'),
      deliveries: count((t) => t.leg === 'delivery'),
      completed: count((t) => t.outcome === OUTCOME.COMPLETED),
      failed: count((t) => t.outcome === OUTCOME.FAILED),
      other: count((t) => ![OUTCOME.COMPLETED, OUTCOME.FAILED, 'running'].includes(t.outcome)),
      toCheck: count((t) => t.check != null),
      averagePickupSeconds: average('pickup'),
      averageDeliverySeconds: average('delivery'),
    },
    running: all.some((t) => t.start != null && t.ended == null && t.start < rangeEnd && now >= rangeStart && now < rangeEnd),
    days: days.reverse(),
  };
}

/** Checks an admin's correction. Returns { startedAt, endedAt, reason } or throws an Error with a message to show. */
function checkCorrection({ startedAt, endedAt, reason } = {}, now = Date.now()) {
  // A time without a zone would be read on the server's own clock.
  const read = (v) => (typeof v === 'string' && /(?:Z|[+-]\d{2}:?\d{2})$/.test(v.trim()) ? ms(v.trim()) : null);
  const start = read(startedAt);
  const end = read(endedAt);
  const why = String(reason ?? '').trim();
  if (start == null || end == null) throw new Error('Enter the start and the finish of the trip.');
  if (end <= start) throw new Error('The finish must be after the start.');
  if (end > now + MINUTE) throw new Error('The finish cannot be in the future.');
  if (end - start > MAX_TRIP) throw new Error('One trip cannot be longer than 16 hours.');
  if (why.length < 3) throw new Error('Write why the time is changed.');
  if (why.length > 300) throw new Error('Keep the reason under 300 characters.');
  return { startedAt: new Date(start), endedAt: new Date(end), reason: why };
}

module.exports = {
  OUTCOME,
  UNCONFIRMED_AFTER,
  GIVE_UP_AFTER,
  DEFAULT_ZONE,
  tripStep,
  outcomeOf,
  applyEvent,
  tripsFromHistory,
  summarise,
  checkCorrection,
  safeZone,
};
