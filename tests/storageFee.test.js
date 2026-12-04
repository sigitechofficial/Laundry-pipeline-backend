'use strict';
const assert = require('assert');
// CI has no config/config.json: these pure checks never touch the database.
const modelsPath = require.resolve('../models');
require.cache[modelsPath] = { id: modelsPath, filename: modelsPath, loaded: true, exports: {} };
const { computeFromHistory, describePolicy, validatePolicyInput } = require('../services/storageFeeService');

const DAY = 24 * 3600 * 1000;
const RULES = { freeDays: 7, dailyFee: 1, maxFee: 20 };
const t0 = new Date('2026-11-01T10:00:00Z');
const at = (days) => new Date(t0.getTime() + days * DAY);

// Free days, then £1 per started day, capped.
assert.strictEqual(computeFromHistory([{ statusId: 15, at: t0 }], RULES, { now: at(6.9), currentStatusId: 15 }).amount, 0);
assert.strictEqual(computeFromHistory([{ statusId: 15, at: t0 }], RULES, { now: at(7.1), currentStatusId: 15 }).amount, 1);
assert.strictEqual(computeFromHistory([{ statusId: 15, at: t0 }], RULES, { now: at(9.2), currentStatusId: 15 }).amount, 3);
assert.strictEqual(computeFromHistory([{ statusId: 15, at: t0 }], RULES, { now: at(90), currentStatusId: 15 }).amount, 20);
// Out for delivery stops the clock; a second failure carries on from the days already used.
const two = computeFromHistory([{ statusId: 15, at: t0 }, { statusId: 13, at: at(5) }, { statusId: 15, at: at(6) }], RULES, { now: at(11), currentStatusId: 15 });
assert.strictEqual(two.amount, 3);
assert.strictEqual(two.feeStartsAt.getTime(), at(8).getTime());
// Delivered: no longer accruing.
const done = computeFromHistory([{ statusId: 15, at: t0 }, { statusId: 16, at: at(9.5) }], RULES, { now: at(40), currentStatusId: 16 });
assert.strictEqual(done.accruing, false);
assert.strictEqual(done.amount, 3);
// Never failed delivery: nothing.
assert.strictEqual(computeFromHistory([{ statusId: 13, at: t0 }], RULES, { now: at(20), currentStatusId: 13 }).amount, 0);
// No cap (0).
assert.strictEqual(computeFromHistory([{ statusId: 15, at: t0 }], { freeDays: 0, dailyFee: 2, maxFee: 0 }, { now: at(30), currentStatusId: 15 }).amount, 60);

assert.strictEqual(describePolicy(RULES, '£'), 'Free storage for 7 days after a missed delivery, then £1.00 a day (at most £20.00).');
assert.throws(() => validatePolicyInput({ freeDays: 7, dailyFee: 5, maxFee: 2 }), /maxFee/);
assert.throws(() => validatePolicyInput({ freeDays: -1 }), /freeDays/);
assert.deepStrictEqual(validatePolicyInput({}).freeDays, 7);

console.log('storageFee.test.js: all assertions passed');
process.exit(0);
