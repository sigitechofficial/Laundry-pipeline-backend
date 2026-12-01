'use strict';

/**
 * Recurring series tip (services/Customer/recurringTipService.js): what amounts are
 * accepted. The DB flow (upcoming order updated, next order uses the series tip)
 * was checked against a local database.
 *   node tests/recurringTip.test.js
 */

const assert = require('assert');

// No database in CI: stand-in models (only pure helpers are tested here).
require('./helpers/stubModels')();
const { parseTipAmount, MAX_TIP } = require('../services/Customer/recurringTipService');
const { bookingTipAmountFromTips } = require('../utils/bookingTips');

assert.strictEqual(parseTipAmount('2.50'), 2.5);
assert.strictEqual(parseTipAmount(0), 0, '0 removes the tip');
assert.strictEqual(parseTipAmount(''), 0, 'empty removes the tip');
assert.strictEqual(parseTipAmount(null), 0);
assert.strictEqual(parseTipAmount(MAX_TIP), MAX_TIP);
assert.throws(() => parseTipAmount(-1), /0 or more/);
assert.throws(() => parseTipAmount('abc'), /0 or more/);
assert.throws(() => parseTipAmount(MAX_TIP + 1), /at most/);
assert.throws(() => parseTipAmount('1.005'), /2 decimal/);

// The next order copies the booking-time tip only, never a post-delivery extra tip.
assert.strictEqual(
    bookingTipAmountFromTips([
        { source: 'post_complete', amount: '5.00' },
        { source: 'booking', amount: '2.00' },
    ]),
    2
);

console.log('recurringTip.test.js: ok');
