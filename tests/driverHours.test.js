'use strict';
const assert = require('assert');
const { applyEvent, tripsFromHistory, summarise, checkCorrection } = require('../utils/driverHours');

const T = (s) => Date.parse(`2026-12-${s}:00Z`); // "10T09:00", London = UTC in winter
let id = 0;
const trip = (start, end, extra = {}) => ({
  id: ++id, bookingId: id, leg: 'pickup', outcome: end ? 'completed' : null,
  startedAt: start && T(start), endedAt: end && T(end), ...extra,
});
const day = (trips, date = '2026-12-10', more = {}) => summarise(trips, { from: date, to: date, timeZone: 'Europe/London', now: T('20T12:00'), ...more });
const H = 3600;

// ── Steps of a trip ──
const run = (events, open = null) => events.reduce((state, e) => {
  const r = applyEvent(state.open, { driverId: 7, ...e });
  if (r.close) { state.done.push({ ...state.open, ...r.close }); state.open = null; }
  if (r.start) state.open = r.start;
  if (r.change) state.open = { ...state.open, ...r.change };
  return state;
}, { open, done: [] });

let s = run([{ statusId: 4, at: 1000 }, { statusId: 5, at: 5000 }, { statusId: 7, at: 7000 }, { statusId: 8, at: 9000 }]);
assert.deepStrictEqual(s.done, [{ driverId: 7, leg: 'pickup', startedAt: 1000, arrivedAt: 5000, customerDoneAt: 7000, endedAt: 9000, outcome: 'completed' }]);
s = run([{ statusId: 13, at: 1000 }, { statusId: 14, at: 5000 }, { statusId: 17, at: 6000 }, { statusId: 17, at: 6500 }]);
assert.deepStrictEqual(s.done.map((t) => [t.leg, t.endedAt, t.customerDoneAt, t.outcome]), [['delivery', 6000, 6000, 'completed']], 'Completed twice counts once');
assert.strictEqual(run([{ statusId: 13, at: 1 }, { statusId: 14, at: 2 }, { statusId: 15, at: 3 }]).done[0].outcome, 'failed');
assert.strictEqual(run([{ statusId: 4, at: 1 }, { statusId: 5, at: 2 }, { statusId: 3, at: 3, failed: true }]).done[0].outcome, 'failed');
assert.strictEqual(run([{ statusId: 4, at: 1 }, { statusId: 3, at: 3 }]).done[0].outcome, 'stopped');
assert.strictEqual(run([{ statusId: 4, at: 1 }, { statusId: 19, at: 3 }]).done[0].outcome, 'cancelled');
assert.strictEqual(run([{ statusId: 13, at: 1 }, { statusId: 12, at: 3 }]).done[0].outcome, 'stopped');
assert.strictEqual(run([{ statusId: 13, at: 1 }, { statusId: 17, at: 3, failed: true }]).done[0].outcome, 'completed');
// Given to another driver on the way: both keep their own time.
s = run([{ statusId: 4, at: 1000 }, { statusId: 4, at: 4000, driverId: 9 }, { statusId: 8, at: 9000, driverId: 9 }]);
assert.deepStrictEqual(s.done.map((t) => [t.driverId, t.startedAt, t.endedAt, t.outcome]), [[7, 1000, 4000, 'reassigned'], [9, 4000, 9000, 'completed']]);
// Reported twice, "arrived" taken back, no driver, a clock behind.
s = run([{ statusId: 4, at: 1000 }, { statusId: 4, at: 2000 }, { statusId: 5, at: 3000 }, { statusId: 4, at: 4000 }]);
assert.strictEqual(s.open.startedAt, 1000);
assert.strictEqual(s.open.arrivedAt, null);
assert.strictEqual(run([{ statusId: 4, at: 1000, driverId: null }]).open, null);
assert.strictEqual(run([{ statusId: 4, at: 5000 }, { statusId: 8, at: 1000 }]).done[0].endedAt, 5000, 'never negative');
assert.deepStrictEqual(run([{ statusId: 1, at: 1 }, { statusId: 11, at: 2 }, { statusId: 17, at: 3 }]), { open: null, done: [] });

// ── From history ──
const h = tripsFromHistory([
  { id: 1, statusId: 4, at: 1000, who: 5 }, { id: 2, statusId: 7, at: 3000 }, { id: 3, statusId: 8, at: 4000 },
  { id: 4, statusId: 13, at: 9000, who: 6 }, { id: 5, statusId: 16, at: 9500 }, { id: 6, statusId: 17, at: 9500 },
], { driverOf: (_leg, r) => r.who });
assert.deepStrictEqual(h.map((t) => [t.driverId, t.leg, t.endedAt - t.startedAt]), [[5, 'pickup', 3000], [6, 'delivery', 500]]);

// ── Adding up ──
let r = day([trip('10T09:00', '10T09:40'), trip('10T10:00', '10T10:30')]);
assert.strictEqual(r.totals.workedSeconds, 70 * 60);
assert.strictEqual(r.days[0].spanSeconds, 90 * 60);
assert.strictEqual(r.days[0].betweenJobsSeconds, 20 * 60);
// Three orders in the van at once are one hour, not three.
r = day([trip('10T09:00', '10T10:00'), trip('10T09:00', '10T09:30'), trip('10T09:10', '10T09:50')]);
assert.strictEqual(r.totals.workedSeconds, H);
assert.ok(r.days[0].trips.every((t) => t.sharedWithOthers));
assert.strictEqual(r.totals.trips, 3);
// Forgot to close it: 20 minutes sure, the night is not counted.
r = summarise([trip('10T14:00', '11T09:00', { arrivedAt: T('10T14:20') })], { from: '2026-12-10', to: '2026-12-11', now: T('20T12:00') });
assert.strictEqual(r.totals.workedSeconds, 20 * 60);
assert.strictEqual(r.totals.unconfirmedSeconds, 18 * H + 40 * 60);
assert.strictEqual(r.days[1].trips[0].check, 'long_gap');
// A long round with taps along the way counts in full.
r = day([trip('10T09:00', '10T14:00'), trip('10T09:00', '10T10:30'), trip('10T09:00', '10T12:00')]);
assert.strictEqual(r.totals.workedSeconds, 5 * H);
assert.strictEqual(r.totals.toCheck, 0);
// Exactly two hours is fine, a second more is not.
assert.strictEqual(day([trip('10T09:00', '10T11:00')]).totals.toCheck, 0);
assert.strictEqual(day([{ ...trip('10T09:00', '10T11:00'), endedAt: T('10T11:00') + 1000 }]).totals.toCheck, 1);
// The unsure part of one trip is work when another trip proves it.
r = day([trip('10T09:00', '10T12:00'), trip('10T10:00', '10T11:00')]);
assert.strictEqual(r.totals.workedSeconds, 3 * H);
// Checked by an admin: counts in full.
r = day([trip('10T09:00', '10T12:30', { reviewedAt: T('11T09:00'), reviewReason: 'Traffic' })]);
assert.strictEqual(r.totals.workedSeconds, 3.5 * H);
assert.strictEqual(r.totals.toCheck, 0);
assert.strictEqual(r.days[0].trips[0].correction.reason, 'Traffic');
// Past midnight: each day gets its own part; the trip is listed once.
r = summarise([trip('10T23:30', '11T00:45')], { from: '2026-12-10', to: '2026-12-11', now: T('20T12:00') });
assert.deepStrictEqual(r.days.map((d) => [d.date, d.workedSeconds, d.trips.length]), [['2026-12-11', 45 * 60, 0], ['2026-12-10', 30 * 60, 1]]);
assert.strictEqual(day([trip('10T23:30', '11T00:45')], '2026-12-11').totals.workedSeconds, 45 * 60);
// Clocks go back on 25 Oct 2026: 00:30 to 02:30 on the wall is three hours of work.
r = summarise([{ id: 1, bookingId: 1, leg: 'delivery', outcome: 'completed', startedAt: '2026-10-24T23:30:00Z', arrivedAt: '2026-10-25T01:00:00Z', endedAt: '2026-10-25T02:30:00Z' }],
  { from: '2026-10-25', to: '2026-10-25', now: T('20T12:00') });
assert.strictEqual(r.totals.workedSeconds, 3 * H);
// The day is the shop's, not the server's.
r = summarise([{ id: 1, bookingId: 1, leg: 'pickup', outcome: 'completed', startedAt: '2026-07-10T23:30:00Z', endedAt: '2026-07-10T23:50:00Z' }],
  { from: '2026-07-01', to: '2026-07-31', now: T('20T12:00') });
assert.strictEqual(r.days[0].date, '2026-07-11');
// Running now; and left running.
r = day([trip('10T09:00', null)], '2026-12-10', { now: T('10T09:25') });
assert.deepStrictEqual([r.running, r.totals.workedSeconds, r.days[0].trips[0].outcome], [true, 25 * 60, 'running']);
r = day([trip('10T09:00', null)], '2026-12-10', { now: T('10T13:00') });
assert.deepStrictEqual([r.totals.workedSeconds, r.totals.unconfirmedSeconds, r.days[0].trips[0].check], [0, 4 * H, 'still_open']);
// Never tapped "on the way"; nothing at all; failed trips count; bad zone.
r = day([trip(null, '10T09:00')]);
assert.deepStrictEqual([r.totals.workedSeconds, r.days[0].trips[0].check], [0, 'no_start']);
assert.deepStrictEqual([day([]).days, day([]).totals.workedSeconds], [[], 0]);
assert.strictEqual(day([trip('10T09:00', '10T09:30', { outcome: 'failed' })]).totals.workedSeconds, 1800);
assert.strictEqual(day([], '2026-12-10', { timeZone: 'Nowhere/Land' }).timeZone, 'Europe/London');
// Parts of a trip; an arrival outside corrected times is not shown.
r = day([trip('10T09:00', '10T09:40', { arrivedAt: T('10T09:15'), customerDoneAt: T('10T09:20') })]);
assert.deepStrictEqual(['toCustomerSeconds', 'atCustomerSeconds', 'toShopSeconds'].map((k) => r.days[0].trips[0][k]), [900, 300, 1200]);
assert.strictEqual(day([trip('10T09:20', '10T09:40', { arrivedAt: T('10T09:15') })]).days[0].trips[0].arrivedAt, null);
// Many random trips: never more than the clock, whole days add up.
for (let n = 0; n < 200; n += 1) {
  const many = Array.from({ length: 12 }, () => {
    const a = T('10T00:00') + Math.floor(Math.random() * 40 * H) * 1000;
    return { id: ++id, bookingId: id, leg: 'pickup', outcome: 'completed', startedAt: a, endedAt: a + Math.floor(Math.random() * 5 * H) * 1000 };
  });
  r = summarise(many, { from: '2026-12-10', to: '2026-12-12', now: T('20T12:00') });
  for (const d of r.days) {
    assert.ok(d.workedSeconds >= 0 && d.workedSeconds + d.unconfirmedSeconds <= 24 * H);
    assert.ok(d.workedSeconds <= d.spanSeconds);
  }
  const covered = new Set();
  many.forEach((t) => { for (let x = t.startedAt; x < t.endedAt; x += 1000) covered.add(x); });
  assert.strictEqual(r.totals.workedSeconds + r.totals.unconfirmedSeconds, covered.size);
}

// ── Corrections ──
const now = T('10T12:00');
const ok = { startedAt: '2026-12-10T09:00:00Z', endedAt: '2026-12-10T10:00:00Z', reason: ' Forgot to finish ' };
assert.strictEqual(checkCorrection(ok, now).reason, 'Forgot to finish');
for (const [bad, message] of [
  [{ endedAt: '2026-12-10T08:00:00Z' }, /after the start/], [{ endedAt: '2026-12-10T13:00:00Z' }, /future/],
  [{ startedAt: '2026-12-09T09:00:00Z' }, /16 hours/], [{ reason: ' ' }, /why/], [{ reason: 'x'.repeat(301) }, /300/],
  [{ startedAt: null }, /start and the finish/], [{ startedAt: '2026-12-10T09:00' }, /start and the finish/], [{ startedAt: 'abc' }, /start and the finish/],
]) assert.throws(() => checkCorrection({ ...ok, ...bad }, now), message);

console.log('driverHours: all tests passed');
