'use strict';

/**
 * Money when on-hold pieces come off the bill: card overpayment back, add-on
 * units that go with a piece, and add-ons on garment tags.
 * Loads no models (runs without config/config.json).
 *   node tests/onHoldRemovalMoney.test.js
 */

const assert = require('assert');
const { overpaymentAfterRemoval } = require('../services/Agent/onHoldRemovalRefundService');
const T = require('../services/Agent/onHoldLineTargetService');
const { addOnsForPiece, lineAddOnsForTags, buildAddOnsForTag } = require('../utils/printLabelAddOns');

const summary = (total, upfront, discount = 0) => ({
    orderSummary: { totalOrderAmount: total, discount },
    paidAtBooking: { totalPaid: upfront },
});

// ── Card overpayment ─────────────────────────────────────────────────────────
// Only the pickup was captured (min 20 + fee 2): the order still costs more, nothing back.
assert.deepStrictEqual(overpaymentAfterRemoval({ held: 22, summary: summary(50, 22) }), { required: 50, refund: 0 });
// Laundry drops under the minimum: the prepaid minimum stays, nothing back.
assert.strictEqual(overpaymentAfterRemoval({ held: 22, summary: summary(12, 22) }).refund, 0);
// Balance of 63 already charged (held 85); after the removal the order is 57: 28 back.
assert.deepStrictEqual(overpaymentAfterRemoval({ held: 85, summary: summary(57, 22) }), { required: 57, refund: 28 });
// Discount lowers what the card has to cover.
assert.strictEqual(overpaymentAfterRemoval({ held: 85, summary: summary(57, 22, 5) }).refund, 33);
// But never below what was prepaid.
assert.strictEqual(overpaymentAfterRemoval({ held: 85, summary: summary(25, 22, 10) }).refund, 63);
// A booking tip on its own card payment is in the total but not in held.
assert.strictEqual(overpaymentAfterRemoval({ held: 85, separateTips: 3, summary: summary(60, 22) }).refund, 28);
// Pennies are not refunded.
assert.strictEqual(overpaymentAfterRemoval({ held: 57.004, summary: summary(57, 22) }).refund, 0);
// Nothing held (cash, or refunded already).
assert.strictEqual(overpaymentAfterRemoval({ held: 0, summary: summary(57, 22) }).refund, 0);

// ── Add-on units that come off ───────────────────────────────────────────────
const stain = { addOnServiceId: 7, name: 'Stain Removal', price: 3, items: 3, pieces: null };
// A 1-piece line with "3x Stain Removal": returning that piece takes all 3 (£9) off.
const one = T.finishOption({
    serviceId: 1, subCategoryId: 2, itemName: 'Wool Trousers', unitPrice: 9,
    targetServiceRowId: 200, targetLineNum: 2, items: 1, addOns: [stain], repairItems: [],
});
const hold = (extra = {}) => ({
    id: 9, noOfItems: 1, deleted: false, targetServiceRowId: 200, targetLineNum: 2,
    targetSignature: JSON.stringify(one.signature), ...extra,
});
assert.strictEqual(T.describeHold(hold(), [one]).amountOff, 18, 'item 9 + 3 x stain 3');
assert.strictEqual(T.addOnUnitsOff(one, { ...stain, coversAllPieces: true }, 1), 3);
// A 5-piece line, add-on on all 5: one piece back takes one unit.
const five = { items: 5 };
assert.strictEqual(T.addOnUnitsOff(five, { items: 5, coversAllPieces: true }, 1), 1);
// The whole 5-piece line back: all 5.
assert.strictEqual(T.addOnUnitsOff(five, { items: 5, coversAllPieces: true }, 5), 5);
// Ticked partial add-on (on 3 of 5): up to its count; not ticked: none.
assert.strictEqual(T.addOnUnitsOff(five, { addOnServiceId: 4, items: 3 }, 5, [4]), 3);
assert.strictEqual(T.addOnUnitsOff(five, { addOnServiceId: 4, items: 3 }, 2, [4]), 2);
assert.strictEqual(T.addOnUnitsOff(five, { addOnServiceId: 4, items: 3 }, 2, []), 0);

// ── Tags ─────────────────────────────────────────────────────────────────────
const flat = { addOnServiceId: 1, name: 'Crease', items: 1, pieces: null, customerSelectedServiceLineId: null };
const line1 = { addOns: [{ addOnServiceId: 7, name: 'Stain Removal', items: 3, pieces: '[1,2,4]', customerSelectedServiceLineId: 11 }] };
const line2 = { addOns: [] };
const rowAddOns = [flat, ...line1.addOns];
// A line with no add-ons of its own no longer shows another line's.
assert.deepStrictEqual(lineAddOnsForTags(rowAddOns, line2, 1, true), []);
// The row's line-less add-ons go with the first line.
assert.deepStrictEqual(lineAddOnsForTags(rowAddOns, line1, 0, true).map((a) => a.name), ['Stain Removal', 'Crease']);
// No split lines: the row's add-ons.
assert.strictEqual(lineAddOnsForTags(rowAddOns, { addOns: [] }, 0, false).length, 2);
// Per piece: Stain Removal only on pieces 1, 2, 4 (x1 each); Crease (pieces unknown) on all.
const tag = (p) => buildAddOnsForTag(addOnsForPiece(lineAddOnsForTags(rowAddOns, line1, 0, true), p)).display;
assert.strictEqual(tag(1), 'Stain Removal x1, Crease x1');
assert.strictEqual(tag(3), 'Crease x1');
assert.strictEqual(tag(4), 'Stain Removal x1, Crease x1');
// Sequelize rows are read through get({ plain: true }).
const row = { get: () => ({ name: 'Re-Proof', items: 2, pieces: [2] }) };
assert.strictEqual(buildAddOnsForTag(addOnsForPiece([row], 2)).display, 'Re-Proof x1');
assert.strictEqual(buildAddOnsForTag(addOnsForPiece([row], 1)).display, 'No add-ons');

console.log('onHoldRemovalMoney.test.js: ok');
