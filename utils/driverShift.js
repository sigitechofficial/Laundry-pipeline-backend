'use strict';

/**
 * A driver's shift: what is paid, and where the time went. Pure functions; the rows are written
 * and read in services/shared/driverShiftService.js.
 *
 * Paid time is the whole shift less the breaks, so driving to a customer, back to the shop and
 * waiting for the next job all count. A job done outside a shift is paid as well.
 *
 * The app sends where the driver is while the shift runs (never on a break). The road itself is
 * not kept: only the places where they stood still, and the stretches of driving between them.
 */

const { union, subtract, clip, overlap, lengthOf } = require('./intervals');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
/** Nobody works longer in one go: such a shift was forgotten. */
const MAX_SHIFT = 16 * HOUR;
/** Within this many metres the driver has not moved (GPS wanders in streets with tall houses). */
const SAME_SPOT = 75;
/** Traffic lights are not a stop. */
const STOP_AFTER = 3 * MINUTE;
/** No position for this long: it is not known where they were… */
const SILENCE = 10 * MINUTE;
/** …unless they are still on the same spot, within this time. */
const STILL_THERE = 60 * MINUTE;
/** A stop this near to the shop or a customer is at the shop or that customer. */
const AT_PLACE = 150;
const WORST_ACCURACY = 100;
/** No jobs for this long: the driver is asked whether they still work… */
const ASK_AFTER = 30 * MINUTE;
/** …and again this long after "Still working". */
const ASK_AGAIN = 60 * MINUTE;

const ms = (v) => {
  if (v == null || v === '') return null;
  const n = v instanceof Date ? v.getTime() : typeof v === 'number' ? v : new Date(v).getTime();
  return Number.isFinite(n) ? n : null;
};
const iso = (n) => (n == null ? null : new Date(n).toISOString());
const seconds = (list) => Math.round(lengthOf(list) / 1000);

function metresBetween(a, b) {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 12742000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** A usable position, or null. 0,0 is what broken phones send. */
function spot(p) {
  if (p?.lat == null || p?.lng == null || p.lat === '' || p.lng === '') return null;
  const lat = Number(p.lat);
  const lng = Number(p.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return lat === 0 && lng === 0 ? null : { lat, lng };
}

/**
 * Follows the driver through new positions.
 * @param {object|null} state what this function returned last time
 * @returns {{ state, closed: object[] }} `closed`: parts that are over; `state.open` still runs.
 *   A part is { kind: 'stop'|'drive', startedAt, endedAt, lat, lng, metres, id? }; closed ones may
 *   have no length, which means they never happened.
 */
function follow(state, points) {
  let open = state?.open ? { ...state.open } : null;
  let anchor = state?.anchor ? { ...state.anchor } : null;
  const closed = [];
  const begin = (p) => {
    open = { kind: 'drive', startedAt: p.at, endedAt: p.at, metres: 0 };
    anchor = { lat: p.lat, lng: p.lng, since: p.at, last: p.at };
  };
  const usable = points
    .map((p) => ({ ...spot(p), at: ms(p?.at), acc: Number(p?.acc) || 0 }))
    .filter((p) => p.lat != null && p.at != null && p.acc <= WORST_ACCURACY)
    .sort((a, b) => a.at - b.at);
  for (const p of usable) {
    if (!open) { begin(p); continue; }
    if (p.at <= anchor.last) continue;
    const moved = metresBetween(anchor, p);
    const silent = p.at - anchor.last;
    if (silent > SILENCE && !(moved <= SAME_SPOT && silent <= STILL_THERE)) {
      closed.push({ ...open, endedAt: anchor.last });
      begin(p);
      continue;
    }
    if (moved <= SAME_SPOT) {
      anchor.last = p.at;
      if (open.kind === 'drive' && anchor.last - anchor.since >= STOP_AFTER) {
        closed.push({ ...open, endedAt: anchor.since });
        open = { kind: 'stop', startedAt: anchor.since, lat: anchor.lat, lng: anchor.lng, metres: 0 };
      }
    } else {
      if (open.kind === 'stop') {
        closed.push({ ...open, endedAt: anchor.last });
        open = { kind: 'drive', startedAt: anchor.last, metres: 0 };
      }
      open.metres += Math.round(moved);
      anchor = { lat: p.lat, lng: p.lng, since: p.at, last: p.at };
    }
    open.endedAt = p.at;
  }
  return { state: open ? { open, anchor } : null, closed };
}

/** One stop when a stray position cut it in two. */
function joinStops(parts) {
  const out = [];
  for (const p of parts.map((x) => ({ ...x, startedAt: ms(x.startedAt), endedAt: ms(x.endedAt), ...(x.kind === 'stop' ? spot(x) : {}) }))
    .filter((x) => x.endedAt > x.startedAt).sort((a, b) => a.startedAt - b.startedAt)) {
    const before = out.map((x) => x.kind).lastIndexOf('stop');
    if (p.kind === 'stop' && before >= 0) {
      const last = out[before];
      if (p.startedAt - last.endedAt <= 2 * MINUTE && metresBetween(last, p) <= 100) {
        last.endedAt = p.endedAt;
        out.length = before + 1;
        continue;
      }
    }
    out.push(p);
  }
  return out;
}

/** Where a stop was: the nearest of the shop and the customers. */
function placeOf(stop, { shop, customers }) {
  let best = { place: 'elsewhere', bookingIds: [], far: AT_PLACE };
  if (shop) {
    const far = metresBetween(stop, shop);
    if (far <= best.far) best = { place: 'shop', bookingIds: [], far };
  }
  for (const c of customers) {
    const far = metresBetween(stop, c);
    if (far < best.far) best = { place: 'customer', bookingIds: [c.bookingId], far };
    else if (best.place === 'customer' && far === best.far) best.bookingIds.push(c.bookingId);
  }
  return { place: best.place, bookingIds: best.bookingIds };
}

function readBreaks(raw) {
  let list = raw;
  if (typeof raw === 'string') {
    try { list = JSON.parse(raw); } catch { list = []; }
  }
  return (Array.isArray(list) ? list : [])
    .map((b) => ({ startedAt: ms(b?.startedAt), endedAt: ms(b?.endedAt) }))
    .filter((b) => b.startedAt != null);
}

/** A shift row as moments, breaks kept inside it. */
function readShift(row, now) {
  const start = ms(row.startedAt);
  const ended = ms(row.endedAt);
  const end = Math.max(start, ended ?? Math.min(now, start + MAX_SHIFT));
  const breaks = readBreaks(row.breaks)
    .map((b) => ({ start: Math.max(start, b.startedAt), end: Math.min(end, b.endedAt ?? end), open: b.endedAt == null && ended == null }))
    .filter((b) => b.end >= b.start);
  const away = union(breaks.map((b) => [b.start, b.end]));
  return { row, start, end, ended, breaks, away, paid: subtract(end > start ? [[start, end]] : [], away) };
}

/**
 * The paid time and the breaks of all shifts, with jobs done outside them.
 * @param {number[][]} jobs time on jobs that counts (from driverHours)
 */
function paidTime(shifts, jobs) {
  const away = union(shifts.flatMap((s) => s.away));
  return { paid: subtract(union([...shifts.flatMap((s) => s.paid), ...jobs]), away), away };
}

/**
 * Whether a driver on a shift has nothing to do.
 * @param {{ startedAt, breaks: object[], hasJobs: boolean, lastJobAt, lastGivenAt, stillWorkingAt }} f moments
 * @returns {{ idleSince: number|null, askAt: number|null }} null while they have work or are on a break
 */
function idleOf({ startedAt, breaks = [], hasJobs, lastJobAt = null, lastGivenAt = null, stillWorkingAt = null }) {
  if (hasJobs || breaks.some((b) => b.endedAt == null)) return { idleSince: null, askAt: null };
  const idleSince = Math.max(startedAt, lastJobAt ?? 0, lastGivenAt ?? 0);
  const back = Math.max(idleSince, ...breaks.map((b) => b.endedAt));
  return { idleSince, askAt: Math.max(back + ASK_AFTER, stillWorkingAt == null ? 0 : stillWorkingAt + ASK_AGAIN) };
}

function presentShift(s) {
  const reviewed = ms(s.row.reviewedAt) != null;
  return {
    id: s.row.id,
    startedAt: iso(s.start),
    endedAt: iso(s.ended),
    running: s.ended == null,
    onBreak: s.breaks.some((b) => b.open),
    startedBy: s.row.startedBy || 'driver',
    endedBy: s.ended == null ? null : s.row.endedBy || 'driver',
    breaks: s.breaks.map((b) => ({ startedAt: iso(b.start), endedAt: b.open ? null : iso(b.end), seconds: Math.round((b.end - b.start) / 1000) })),
    breakSeconds: seconds(s.away),
    paidSeconds: seconds(s.paid),
    check: !reviewed && s.row.endedBy === 'server' ? 'not_ended' : null,
    corrected: reviewed,
    correction: reviewed ? { at: iso(ms(s.row.reviewedAt)), by: s.row.reviewedByName || null, reason: s.row.reviewReason || null } : null,
  };
}

const presentStop = (s, from = s.startedAt, to = s.endedAt) => ({
  startedAt: iso(from), endedAt: iso(to), seconds: Math.round((to - from) / 1000),
  place: s.place, bookingIds: s.bookingIds, lat: s.lat, lng: s.lng,
});

/**
 * Where the paid time went; the parts add up to it.
 * @param {number[][]} paid
 * @param {{ jobs: number[][], atCustomer: number[][], parts: object[] }} known jobs: driving and
 *   doing jobs; atCustomer: between "Arrived" and "Collected"/"Handed over"; parts: with their place
 */
function breakdown(paid, { jobs, atCustomer, parts }) {
  const stops = (place) => union(parts.filter((p) => p.kind === 'stop' && p.place === place).map((p) => [p.startedAt, p.endedAt]));
  const known = union(parts.map((p) => [p.startedAt, p.endedAt]));
  const out = {};
  let rest = paid;
  for (const [key, list] of [
    ['atCustomerSeconds', union([...atCustomer, ...stops('customer')])],
    ['atShopSeconds', stops('shop')],
    ['stoppedSeconds', stops('elsewhere')],
    ['jobDrivingSeconds', jobs],
    ['otherDrivingSeconds', known],
  ]) {
    out[key] = overlap(rest, list);
    rest = subtract(rest, list);
  }
  const totals = Object.fromEntries(Object.entries(out).map(([k, v]) => [k, seconds(v)]));
  // The remainder, so that the parts always add up to the paid time.
  totals.unknownSeconds = Math.max(0, seconds(paid) - Object.values(totals).reduce((a, b) => a + b, 0));
  return totals;
}

/** Checks a shift an admin enters. Returns { startedAt, endedAt, breakMinutes, reason } or throws an Error to show. */
function checkShift({ startedAt, endedAt, breakMinutes, reason } = {}, now = Date.now()) {
  const read = (v) => (typeof v === 'string' && /(?:Z|[+-]\d{2}:?\d{2})$/.test(v.trim()) ? ms(v.trim()) : null);
  const start = read(startedAt);
  const end = read(endedAt);
  const why = String(reason ?? '').trim();
  if (start == null || end == null) throw new Error('Enter the start and the end of the shift.');
  if (end <= start) throw new Error('The end must be after the start.');
  if (end > now + MINUTE) throw new Error('The end cannot be in the future.');
  if (end - start > MAX_SHIFT) throw new Error('One shift cannot be longer than 16 hours.');
  let pause = null;
  if (breakMinutes != null && breakMinutes !== '') {
    pause = Number(breakMinutes);
    if (!Number.isFinite(pause) || pause < 0) throw new Error('Enter the break in minutes.');
    if (pause * MINUTE >= end - start) throw new Error('The break must be shorter than the shift.');
  }
  if (why.length < 3) throw new Error('Write why the shift is changed.');
  if (why.length > 300) throw new Error('Keep the reason under 300 characters.');
  return { startedAt: new Date(start), endedAt: new Date(end), breakMinutes: pause, reason: why };
}

/** The breaks after a correction: as they were when they still add up to it, else one of that length. */
function breaksAfter(breaks, { startedAt, endedAt, breakMinutes }) {
  const start = ms(startedAt);
  const end = ms(endedAt);
  const inside = breaks
    .map((b) => ({ startedAt: Math.max(start, b.startedAt), endedAt: Math.min(end, b.endedAt ?? end) }))
    .filter((b) => b.endedAt > b.startedAt);
  const now = lengthOf(union(inside.map((b) => [b.startedAt, b.endedAt])));
  if (breakMinutes == null || Math.round(now / MINUTE) === Math.round(breakMinutes)) return inside;
  if (breakMinutes === 0) return [];
  const length = breakMinutes * MINUTE;
  const from = Math.min(inside[0]?.startedAt ?? start + Math.floor((end - start - length) / 2), end - length);
  return [{ startedAt: Math.max(start, from), endedAt: Math.max(start, from) + length }];
}

module.exports = {
  MAX_SHIFT, MINUTE, HOUR, ms, spot, metresBetween, follow, joinStops, placeOf, readBreaks, readShift, paidTime,
  presentShift, presentStop, breakdown, checkShift, breaksAfter, clip, idleOf,
};
