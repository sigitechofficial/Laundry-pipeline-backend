'use strict';

/** Website order tracking: what an order number alone may show, and what needs the postcode or email. */

const assert = require('assert');
require('./stubSequelizeModels').install();
const t = require('../services/publicOrderTrackingService');

// Order numbers as people paste them.
assert.strictEqual(t.normaliseOrderNumber(' #2277-831820 '), '2277-831820');
assert.strictEqual(t.normaliseOrderNumber('2277 – 831820'), '2277-831820');
for (const bad of ['2277', '', null, 'abc-123456', '2277-12', "1-123456' OR 1=1"]) assert.strictEqual(t.normaliseOrderNumber(bad), null);

// Steps.
const states = (id) => t.stepsFor(id)?.map((s) => s.state).join(',') ?? null;
assert.strictEqual(states(1), 'current,next,next,next,next');
assert.strictEqual(states(4), 'done,current,next,next,next');
assert.strictEqual(states(18), 'done,done,current,next,next');
assert.strictEqual(states(13), 'done,done,done,current,next');
assert.strictEqual(states(17), 'done,done,done,done,done');
assert.strictEqual(states(19), null);
assert.strictEqual(states(21), null);
for (let id = 1; id <= 24; id += 1) if (![19, 21].includes(id)) assert.ok(t.stepsFor(id), `status ${id} has a step`);

// The proof.
const order = {
  email: 'Sam@Example.test',
  addresses: [{ postalcode: 'NW11 9ES', streetAddress: 'x' }, { postalcode: null, streetAddress: '2 Baker Street, London W1U 6AA, UK' }],
};
for (const ok of ['nw119es', 'NW11 9ES', 'w1u6aa', ' sam@example.TEST ']) assert.strictEqual(t.proofMatches(ok, order), true, ok);
for (const bad of ['', 'NW11', 'London', 'LONDONW1U6AA', 'W1U 6AB', 'other@example.test', '@', 'UK']) assert.strictEqual(t.proofMatches(bad, order), false, bad);
assert.strictEqual(t.proofMatches('@', { email: null, addresses: [null] }), false);

assert.strictEqual(t.maskEmail('samuel@example.test'), 's•••••@example.test');
assert.strictEqual(t.maskPhone('+44 7400 001234'), '•••• 1234');
assert.strictEqual(t.maskPhone(''), null);

// Timeline: the real moment, and no reason, fee or drop-off place without the proof.
const row = {
  bookingStatusId: 15,
  bookingHistories: [{ id: 1, bookingStatusId: 3, date: '2026-12-15', time: '12:24:16', createdAt: '2026-12-15T07:24:16.000Z' }],
  attempts: [
    { id: 5, attemptType: 'delivery', attemptNumber: 1, status: 'failed', failedAt: '2026-12-16T10:00:00.000Z', failureReason: 'Nobody home at flat 4', feeAmount: 5 },
    { id: 6, attemptType: 'pickup', attemptNumber: 1, status: 'unattended', completedAt: '2026-12-15T09:00:00.000Z', unattendedMethod: 'left_with_neighbour' },
  ],
};
const open = t.timelineFor(row, { full: false }).timeline;
assert.strictEqual(open.find((e) => e.id === 'history-1').at, '2026-12-15T07:24:16.000Z');
assert.ok(!/flat 4|neighbour|fee/i.test(JSON.stringify(open)), 'nothing private');
const full = t.timelineFor(row, { full: true }).timeline;
assert.ok(/flat 4/.test(JSON.stringify(full)));

console.log('publicOrderTracking.test.js passed');
