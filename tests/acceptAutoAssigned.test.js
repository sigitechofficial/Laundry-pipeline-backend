'use strict';

/**
 * Accept answer: who the shop's auto-assign gave the job to
 * (agentAcceptOrderService.describeAutoAssignment). No database.
 *   node tests/acceptAutoAssigned.test.js
 */

const assert = require('assert');
const models = require('./helpers/stubModels')();
models.users.findByPk = async (id) => ({ id, firstName: 'Ali', lastName: 'Khan' });
const { describeAutoAssignment } = require('../services/Agent/agentAcceptOrderService');

(async () => {
    assert.deepStrictEqual(
        await describeAutoAssignment({ skipped: false, assignedTo: 9, scope: 'both' }, 4),
        { userId: 9, name: 'Ali Khan', pickup: true, delivery: true });
    assert.deepStrictEqual(
        await describeAutoAssignment({ skipped: false, assignedTo: 9, scope: 'pickup' }, 4),
        { userId: 9, name: 'Ali Khan', pickup: true, delivery: false });
    assert.strictEqual(await describeAutoAssignment({ skipped: true, reason: 'disabled' }, 4), null, 'auto-assign off');
    assert.strictEqual(await describeAutoAssignment({ skipped: false, assignedTo: 4, scope: 'both' }, 4), null,
        'fell back to the owner: nothing to take back');
    assert.strictEqual(await describeAutoAssignment(null, 4), null);
    console.log('acceptAutoAssigned.test.js: ok');
})().catch((err) => { console.error(err); process.exit(1); });
