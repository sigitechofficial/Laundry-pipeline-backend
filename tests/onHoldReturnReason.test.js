'use strict';

/**
 * Why a customer has an on-hold item returned uncleaned (utils/onHoldReturnReasons.js)
 * and the shop's push once every item is answered (utils/onHoldSummary.js).
 *   node tests/onHoldReturnReason.test.js
 */

const assert = require('assert');
const { cleanReturnReason, returnReasonLabel, RETURN_REASONS } = require('../utils/onHoldReturnReasons');
const { onHoldAnswerSummary, toAdminOnHoldItem } = require('../utils/onHoldSummary');

// Keeping clears any reason
assert.deepStrictEqual(cleanReturnReason({ keep: true, code: 'clean_elsewhere', note: ' ok ' }), { code: null, note: 'ok' });
// A return with a known reason
assert.deepStrictEqual(cleanReturnReason({ keep: false, code: 'clean_elsewhere' }), { code: 'clean_elsewhere', note: null });
// Older apps send no reason: still accepted
assert.deepStrictEqual(cleanReturnReason({ keep: false }), { code: null, note: null });
// Unknown reason, and Other without a note, are refused
assert.throws(() => cleanReturnReason({ keep: false, code: 'because' }), /returnReason must be one of/);
assert.throws(() => cleanReturnReason({ keep: false, code: 'other', note: '  ' }), /note when the reason is Other/);
assert.strictEqual(cleanReturnReason({ keep: false, code: 'other', note: 'Gift' }).note, 'Gift');
assert.strictEqual(returnReasonLabel('valuable_or_sentimental'), RETURN_REASONS.valuable_or_sentimental);
assert.strictEqual(returnReasonLabel('nope'), null);

const shirt = (id, keep, code) => ({
    id, noOfItems: 1, responseConformation: true, customerResponse: keep, returnReasonCode: code, deleted: false,
    service: { name: 'Dry Clean' }, subCategory: { name: `Shirt ${id}` }, description: 'Risk: Colour may run. Note: x',
});
const body = onHoldAnswerSummary([shirt(1, true), shirt(2, true), shirt(3, false, 'clean_elsewhere')], '12-345');
assert.strictEqual(body, "Order #12-345: clean 2 · return uncleaned 1: Dry Clean · Shirt 3 (I'll get it cleaned elsewhere)");
assert.strictEqual(onHoldAnswerSummary([shirt(1, true)], '9'), 'Order #9: clean 1');

const admin = toAdminOnHoldItem(shirt(3, false, 'risk_too_high'));
assert.strictEqual(admin.returnReasonLabel, "I don't want to risk damage");
assert.strictEqual(toAdminOnHoldItem(shirt(1, true, 'risk_too_high')).returnReasonLabel, null, 'kept: no reason');

console.log('onHoldReturnReason.test.js: ok');
