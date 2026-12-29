'use strict';

/** The paid time of a shift and where it went (utils/driverShift.js, utils/driverHours.js). */
const assert = require('assert');
const { follow, joinStops, checkShift, breaksAfter, placeOf, spot } = require('../utils/driverShift');
const { summarise } = require('../utils/driverHours');

const T = (s) => Date.parse(`2026-12-${s}Z`);
const M = 60 * 1000;
const SHOP = { lat: 51.5, lng: -0.1 };
const CUST = { lat: 51.55, lng: -0.1 };
const LAYBY = { lat: 51.525, lng: -0.1 };
const day = (shifts, trips = [], extra = {}) => summarise(trips, { from: '2026-12-10', to: '2026-12-10', now: T('11T12:00'), shifts, shop: SHOP, ...extra });
const shift = (a, b, more = {}) => ({ id: 1, startedAt: T(a), endedAt: b && T(b), endedBy: 'driver', ...more });
const pause = (...list) => JSON.stringify(list.map(([a, b]) => ({ startedAt: new Date(T(a)).toISOString(), endedAt: b ? new Date(T(b)).toISOString() : null })));
const trip = (a, b, more = {}) => ({ id: 9, bookingId: 77, leg: 'delivery', outcome: 'completed', startedAt: T(a), endedAt: T(b), ...more });
const parts = (d) => Object.values(d.breakdown).reduce((x, y) => x + y, 0);

// ── What is paid ──
let r = day([shift('10T09:00', '10T17:00', { breaks: pause(['10T12:00', '10T12:30']) })]);
assert.strictEqual(r.totals.paidSeconds, 7.5 * 3600);
assert.strictEqual(r.totals.breakSeconds, 1800);
assert.strictEqual(r.days[0].breakdown.unknownSeconds, 7.5 * 3600, 'no location: said so');
// The drive back and waiting are inside; jobs do not count twice.
r = day([shift('10T09:00', '10T11:00')], [trip('10T09:30', '10T10:00'), trip('10T09:40', '10T10:10', { id: 10, bookingId: 78 })]);
assert.deepStrictEqual([r.totals.paidSeconds, r.totals.workedSeconds], [7200, 2400]);
// Without a shift: the jobs, as before.
r = day([], [trip('10T09:30', '10T10:00')]);
assert.deepStrictEqual([r.totals.paidSeconds, r.totals.workedSeconds], [1800, 1800]);
// A job before "Start shift", and one after "End shift", are paid too.
r = day([shift('10T09:15', '10T10:00')], [trip('10T09:00', '10T09:30'), trip('10T10:30', '10T10:40', { id: 10 })]);
assert.strictEqual(r.totals.paidSeconds, 3600 + 600);
// A trip left open for hours: the shift pays, nothing is "not counted yet".
r = day([shift('10T09:00', '10T17:00')], [trip('10T10:00', '10T15:00')]);
assert.deepStrictEqual([r.totals.paidSeconds, r.totals.unconfirmedSeconds, r.totals.toCheck], [8 * 3600, 0, 1]);
// A break is not paid even when an order is in the van; overlapping breaks count once.
r = day([shift('10T09:00', '10T11:00', { breaks: pause(['10T09:30', '10T10:00'], ['10T09:45', '10T10:00']) })], [trip('10T09:20', '10T10:20')]);
assert.strictEqual(r.totals.paidSeconds, 5400);
// Over midnight, split; listed on the day it began.
r = summarise([], { from: '2026-12-10', to: '2026-12-11', now: T('20T00:00'), shifts: [shift('10T22:00', '11T02:00')] });
assert.deepStrictEqual(r.days.map((d) => [d.paidSeconds, d.shifts.length]), [[7200, 0], [7200, 1]]);
// Running, on a break that is still open; forgotten and never ended: not beyond 16 hours.
r = day([shift('10T09:00', null, { breaks: pause(['10T10:00', null]) })], [], { now: T('10T10:20') });
assert.deepStrictEqual([r.totals.paidSeconds, r.onShift, r.days[0].shifts[0].onBreak], [3600, true, true]);
r = summarise([], { from: '2026-12-10', to: '2026-12-12', now: T('20T00:00'), shifts: [shift('10T09:00', null)] });
assert.strictEqual(r.totals.paidSeconds, 16 * 3600);
assert.strictEqual(day([shift('10T09:00', '10T10:00', { endedBy: 'server' })]).totals.toCheck, 1);
assert.strictEqual(day([shift('10T09:00', '10T10:00', { endedBy: 'server', reviewedAt: T('11T09:00') })]).totals.toCheck, 0);
// Broken break text, nonsense breaks.
for (const breaks of ['{', 'null', '[{"startedAt":"x"}]', pause(['10T07:00', '10T08:00']), pause(['10T09:30', '10T09:20'])]) {
  assert.strictEqual(day([shift('10T09:00', '10T10:00', { breaks })]).totals.paidSeconds, 3600, breaks);
}
// The clock change: a night shift of 25 October 2026 is one hour longer than the clock says.
r = summarise([], { from: '2026-10-24', to: '2026-10-25', timeZone: 'Europe/London', now: T('20T00:00'), shifts: [{ id: 1, startedAt: Date.parse('2026-10-24T21:00Z'), endedAt: Date.parse('2026-10-25T06:00Z') }] });
assert.strictEqual(r.totals.paidSeconds, 9 * 3600);

// ── Nothing to do: when they are asked ──
const { idleOf } = require('../utils/driverShift');
const idle = (more = {}) => { const x = idleOf({ startedAt: 0, hasJobs: false, ...more }); return [x.idleSince, x.askAt].map((v) => v && v / M); };
assert.deepStrictEqual(idle(), [0, 30], 'no job at all: from the start');
assert.deepStrictEqual(idle({ lastJobAt: 60 * M }), [60, 90]);
assert.deepStrictEqual(idle({ lastJobAt: 60 * M, lastGivenAt: 80 * M }), [80, 110], 'a job was given and taken back');
assert.deepStrictEqual(idle({ hasJobs: true }), [null, null]);
assert.deepStrictEqual(idle({ breaks: [{ startedAt: 5 * M, endedAt: null }] }), [null, null], 'on a break');
assert.deepStrictEqual(idle({ breaks: [{ startedAt: 5 * M, endedAt: 45 * M }] }), [0, 75], 'back from a break');
assert.deepStrictEqual(idle({ stillWorkingAt: 31 * M }), [0, 91], 'said yes: asked again an hour later');
assert.deepStrictEqual(idle({ stillWorkingAt: 31 * M, lastJobAt: 100 * M }), [100, 130]);

// ── Following the driver ──
const walk = (list) => { // [place, from, to] every 30 seconds
  const out = [];
  for (const [p, a, b, q] of list) {
    const [from, to] = [T(a), T(b)];
    for (let at = from; at <= to; at += 30 * 1000) {
      const k = q ? (at - from) / (to - from) : 0;
      out.push({ at, lat: p.lat + (q ? (q.lat - p.lat) * k : 0) + ((at / 30000) % 3) * 0.0001, lng: p.lng });
    }
  }
  return out;
};
const run = (points, size = points.length || 1) => {
  let state = null;
  const closed = [];
  for (let i = 0; i < points.length; i += size) {
    const next = follow(state && JSON.parse(JSON.stringify(state)), points.slice(i, i + size));
    state = next.state;
    closed.push(...next.closed);
  }
  return joinStops([...closed, ...(state ? [state.open] : [])]);
};
const trail = walk([
  [SHOP, '10T09:00', '10T09:10'], [SHOP, '10T09:10:30', '10T09:20', LAYBY], [LAYBY, '10T09:20:30', '10T09:32'],
  [LAYBY, '10T09:32:30', '10T09:42', CUST], [CUST, '10T09:42:30', '10T09:50'], [CUST, '10T09:50:30', '10T10:10', SHOP], [SHOP, '10T10:10:30', '10T10:30'],
]);
const seen = run(trail);
assert.deepStrictEqual(seen.map((p) => p.kind), ['stop', 'drive', 'stop', 'drive', 'stop', 'drive', 'stop']);
const layby = seen[2];
assert.ok(Math.abs((layby.endedAt - layby.startedAt) - 12 * M) < 90 * 1000, `lay-by ${(layby.endedAt - layby.startedAt) / M} min`);
const metres = seen.reduce((n, p) => n + p.metres, 0);
assert.ok(metres > 10500 && metres < 11800, `${metres} m`); // 11.1 km there and back
// However the phone groups its points, the answer is the same.
for (const size of [1, 2, 7, 40]) assert.deepStrictEqual(run(trail, size), seen, `batches of ${size}`);
// Twice, out of order: nothing changes.
const again = follow(follow(null, trail).state, trail);
assert.deepStrictEqual(again.closed, []);
assert.deepStrictEqual(run([...trail].reverse()), seen);
// Traffic lights are no stop; bad positions are ignored; one stray position does not cut a stop in two.
assert.deepStrictEqual(run(walk([[SHOP, '10T09:00', '10T09:05', LAYBY], [LAYBY, '10T09:05:30', '10T09:07'], [LAYBY, '10T09:07:30', '10T09:12', CUST]])).map((p) => p.kind), ['drive']);
assert.strictEqual(follow(null, [{ lat: 0, lng: 0, at: T('10T09:00') }, { lat: 'x', lng: 1, at: T('10T09:00') }, { lat: 91, lng: 1, at: 1 }, { ...SHOP, at: 'x' }, { ...SHOP, at: T('10T09:00'), acc: 900 }, null].filter(Boolean)).state, null);
const stray = walk([[SHOP, '10T09:00', '10T09:20']]);
stray[20] = { ...LAYBY, at: stray[20].at };
assert.deepStrictEqual(run(stray).map((p) => p.kind), ['stop']);
// Phone silent: unknown when it comes back somewhere else, still a stop on the same spot.
let quiet = run([...walk([[SHOP, '10T09:00', '10T09:05']]), ...walk([[CUST, '10T09:40', '10T09:50']])]);
assert.deepStrictEqual(quiet.map((p) => [p.kind, (p.endedAt - p.startedAt) / M]), [['stop', 5], ['stop', 10]]);
quiet = run([...walk([[SHOP, '10T09:00', '10T09:05']]), ...walk([[SHOP, '10T09:40', '10T09:50']])]);
assert.deepStrictEqual(quiet.map((p) => (p.endedAt - p.startedAt) / M), [50]);

// ── Where the time went ──
const job = trip('10T09:10', '10T09:50', { arrivedAt: T('10T09:42'), customerLat: String(CUST.lat), customerLng: String(CUST.lng), expectedSeconds: 1200 });
r = day([shift('10T09:00', '10T11:00')], [job], { parts: seen });
const d = r.days[0];
assert.strictEqual(parts(d), d.paidSeconds, 'the parts add up');
assert.deepStrictEqual(d.stops.map((s) => s.place), ['elsewhere']);
assert.ok(d.breakdown.stoppedSeconds > 650 && d.breakdown.stoppedSeconds < 800);
assert.ok(d.breakdown.otherDrivingSeconds > 1100 && d.breakdown.otherDrivingSeconds < 1300, 'the drive back');
assert.ok(Math.abs(d.breakdown.unknownSeconds - 1800) < 60, 'no location in the last half hour');
const [t] = d.trips;
assert.deepStrictEqual([t.toCustomerSeconds, t.expectedSeconds, t.extraSeconds], [1920, 1200, 720]);
assert.deepStrictEqual(t.stops.map((s) => s.place), ['elsewhere']);
// No position for the customer or shop: still an answer.
assert.strictEqual(parts(day([shift('10T09:00', '10T11:00')], [trip('10T09:10', '10T09:50')], { parts: seen, shop: { lat: '', lng: null } }).days[0]), 7200);
assert.strictEqual(spot({ lat: '', lng: '' }), null);
assert.deepStrictEqual(placeOf(CUST, { shop: spot(SHOP), customers: [{ bookingId: 1, ...CUST }, { bookingId: 2, ...CUST }] }).bookingIds, [1, 2]);
// Any mix: parts always add up, never more than the clock.
for (let n = 0; n < 200; n += 1) {
  const at = () => T('10T00:00') + Math.floor(Math.random() * 86400) * 1000;
  const pair = () => [at(), at()].sort((a, b) => a - b);
  const [sa, sb] = pair();
  const [ba, bb] = pair();
  const res = summarise(
    Array.from({ length: 5 }, (_, i) => { const [a, b] = pair(); return { id: i, bookingId: i, leg: 'pickup', outcome: 'completed', startedAt: a, endedAt: b, arrivedAt: a + 1000 }; }),
    { from: '2026-12-10', to: '2026-12-10', now: T('20T00:00'), shop: SHOP, shifts: [{ id: 1, startedAt: sa, endedAt: sb, breaks: JSON.stringify([{ startedAt: new Date(ba), endedAt: new Date(bb) }]) }],
      parts: Array.from({ length: 6 }, () => { const [a, b] = pair(); return { kind: Math.random() < 0.5 ? 'stop' : 'drive', startedAt: a, endedAt: b, ...(Math.random() < 0.5 ? SHOP : LAYBY), metres: 5 }; }) });
  for (const x of res.days) {
    assert.strictEqual(parts(x), x.paidSeconds);
    assert.ok(x.paidSeconds + x.breakSeconds <= 86400);
  }
}

// ── The office's correction ──
const now = T('10T18:00');
const good = { startedAt: '2026-12-10T09:00:00Z', endedAt: '2026-12-10T17:00:00Z', breakMinutes: 30, reason: 'Forgot to end' };
assert.strictEqual(checkShift(good, now).breakMinutes, 30);
for (const [bad, message] of [
  [{ endedAt: '2026-12-10T08:00:00Z' }, /after the start/], [{ endedAt: '2026-12-10T19:00:00Z' }, /future/], [{ startedAt: '2026-12-09T17:00:00Z' }, /16 hours/],
  [{ breakMinutes: 480 }, /shorter/], [{ breakMinutes: -1 }, /minutes/], [{ breakMinutes: 'abc' }, /minutes/], [{ reason: '' }, /why/], [{ startedAt: '2026-12-10T09:00' }, /start and the end/],
]) assert.throws(() => checkShift({ ...good, ...bad }, now), message);
const had = [{ startedAt: T('10T12:00'), endedAt: T('10T12:30') }];
const range = { startedAt: T('10T09:00'), endedAt: T('10T17:00') };
assert.deepStrictEqual(breaksAfter(had, { ...range, breakMinutes: 30 }), had);
assert.deepStrictEqual(breaksAfter(had, { ...range, breakMinutes: null }), had);
assert.deepStrictEqual(breaksAfter(had, { ...range, breakMinutes: 0 }), []);
for (const minutes of [45, 400]) {
  const [b] = breaksAfter(had, { ...range, breakMinutes: minutes });
  assert.strictEqual(b.endedAt - b.startedAt, minutes * M);
  assert.ok(b.startedAt >= range.startedAt && b.endedAt <= range.endedAt);
}
console.log('driverShift: all tests passed');
