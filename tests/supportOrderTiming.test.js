'use strict';

/**
 * Support ticket order panel: collection / delivery status chip (pure, no database).
 * Windows are wall-clock times in the order's time zone; early is measured against the
 * window start, late against the window end; both edges are on time.
 */

const assert = require('assert');
const { legTiming, formatMinutes, slotDayOf, STATE } = require('../services/support/supportOrderTiming');

const LON = 'Europe/London';
const at = (iso) => new Date(iso);
const leg = (over) => legTiming({ date: '2026-12-07', from: '09:00:00', to: '11:00:00', timeZone: LON, ...over });

// Durations
assert.strictEqual(formatMinutes(0), '0 m');
assert.strictEqual(formatMinutes(25), '25 m');
assert.strictEqual(formatMinutes(60), '1 h');
assert.strictEqual(formatMinutes(135), '2 h 15 m');
assert.strictEqual(formatMinutes(24 * 60), '1 d');
assert.strictEqual(formatMinutes(26 * 60 + 5), '1 d 2 h');

// Slot day: as stored, never shifted by a zone
assert.strictEqual(slotDayOf('2026-12-07'), '2026-12-07');
assert.strictEqual(slotDayOf('2026-12-07 00:00:00'), '2026-12-07');
assert.strictEqual(slotDayOf(new Date('2026-12-07T00:00:00Z')), '2026-12-07');
assert.strictEqual(slotDayOf(null), null);
assert.strictEqual(slotDayOf('nonsense'), null);

// Done: on time at both edges (London is UTC+0 in December)
assert.strictEqual(leg({ completedAt: at('2026-12-07T09:00:00Z') }).state, STATE.DONE_ON_TIME);
assert.strictEqual(leg({ completedAt: at('2026-12-07T11:00:00Z') }).state, STATE.DONE_ON_TIME);
assert.strictEqual(leg({ completedAt: at('2026-12-07T10:15:00Z') }).label, 'Done · on time');
// Early: against the window start
let r = leg({ completedAt: at('2026-12-07T08:35:00Z') });
assert.deepStrictEqual([r.state, r.minutesEarly, r.label, r.tone], [STATE.DONE_EARLY, 25, 'Done · 25 m early', 'info']);
r = leg({ completedAt: at('2026-12-07T08:59:30Z') });
assert.deepStrictEqual([r.state, r.minutesEarly], [STATE.DONE_EARLY, 1]); // 30 s early rounds up to 1 m
// Late: against the window end
r = leg({ completedAt: at('2026-12-07T12:00:00Z') });
assert.deepStrictEqual([r.state, r.minutesLate, r.label, r.tone], [STATE.DONE_LATE, 60, 'Done · 1 h late', 'danger']);
r = leg({ completedAt: at('2026-12-07T11:00:01Z') });
assert.deepStrictEqual([r.state, r.minutesLate, r.label], [STATE.DONE_LATE, 1, 'Done · 1 m late']);

// Pending: before the window → minutes to the start; inside → minutes left; after → late by
r = leg({ now: at('2026-12-07T06:00:00Z') });
assert.deepStrictEqual([r.state, r.minutesUntil, r.label], [STATE.PENDING, 180, 'Pending · in 3 h']);
r = leg({ now: at('2026-12-07T09:00:00Z') });
assert.deepStrictEqual([r.state, r.minutesLeft], [STATE.PENDING_WINDOW, 120]);
r = leg({ now: at('2026-12-07T11:00:00Z') });
assert.deepStrictEqual([r.state, r.minutesLeft], [STATE.PENDING_WINDOW, 0]);
r = leg({ now: at('2026-12-07T13:15:00Z') });
assert.deepStrictEqual([r.state, r.minutesLate, r.label, r.tone], [STATE.PENDING_LATE, 135, 'Pending · late by 2 h 15 m', 'danger']);

// Time zone: the window is London wall clock, so in summer (UTC+1) 09:00 is 08:00 UTC
const summer = (over) => legTiming({ date: '2026-07-01', from: '09:00', to: '11:00', timeZone: LON, ...over });
assert.strictEqual(summer({ completedAt: at('2026-07-01T08:00:00Z') }).state, STATE.DONE_ON_TIME);
assert.strictEqual(summer({ completedAt: at('2026-07-01T07:59:00Z') }).minutesEarly, 1);
assert.strictEqual(summer({ completedAt: at('2026-07-01T10:30:00Z') }).minutesLate, 30);
assert.strictEqual(summer({ completedAt: at('2026-07-01T10:30:00Z') }).windowEnd, '2026-07-01T10:00:00.000Z');
// Another zone: Dubai (UTC+4)
r = legTiming({ date: '2026-12-07', from: '09:00', to: '11:00', timeZone: 'Asia/Dubai', completedAt: at('2026-12-07T07:20:00Z') });
assert.deepStrictEqual([r.state, r.minutesLate], [STATE.DONE_LATE, 20]);
// DST change day in London (29 Mar 2026: 01:00 → 02:00): a 09:00–11:00 window is 08:00–10:00 UTC
r = legTiming({ date: '2026-03-29', from: '09:00', to: '11:00', timeZone: LON, completedAt: at('2026-03-29T10:00:00Z') });
assert.strictEqual(r.state, STATE.DONE_ON_TIME);
// Labels in the order's zone
r = summer({ completedAt: at('2026-07-01T08:40:00Z') });
assert.strictEqual(r.shouldBe, 'Wed 1 Jul 2026, 09:00–11:00');
assert.strictEqual(r.doneAtLabel, 'Wed 1 Jul 2026, 09:40');

// Not scheduled / cancelled / unknown window
assert.strictEqual(legTiming({ date: null, from: null, to: null, timeZone: LON }).state, STATE.NOT_SCHEDULED);
assert.strictEqual(legTiming({ date: null, from: null, to: null, timeZone: LON }).label, 'Not scheduled');
assert.strictEqual(leg({ cancelled: true, now: at('2026-12-08T00:00:00Z') }).state, STATE.CANCELLED);
assert.strictEqual(leg({ cancelled: true, completedAt: at('2026-12-07T10:00:00Z') }).state, STATE.DONE_ON_TIME); // done before it was cancelled
assert.strictEqual(leg({ timeZone: null, completedAt: at('2026-12-07T10:00:00Z') }).state, STATE.DONE); // no zone: no comparison
assert.strictEqual(leg({ timeZone: 'Not/AZone', now: at('2026-12-07T10:00:00Z') }).state, STATE.NOT_SCHEDULED);
assert.strictEqual(leg({ from: '11:00', to: '09:00', now: at('2026-12-07T10:00:00Z') }).state, STATE.NOT_SCHEDULED); // bad window
assert.strictEqual(leg({ completedAt: 'garbage', now: at('2026-12-07T06:00:00Z') }).state, STATE.PENDING);

console.log('supportOrderTiming.test.js passed');
