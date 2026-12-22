'use strict';

/** Shop note per service line (with or without add-ons).  node tests/lineInstructions.test.js */

const assert = require('assert');
const { normalizeLineInstructions, resolveServiceLinesFromPayload, LINE_INSTRUCTIONS_MAX } = require('../utils/invoiceLineTotals');

assert.strictEqual(normalizeLineInstructions(undefined), null);
assert.strictEqual(normalizeLineInstructions(null), null);
assert.strictEqual(normalizeLineInstructions('   '), null);
assert.strictEqual(normalizeLineInstructions('  Press with crease \r\n'), 'Press with crease');
assert.strictEqual(normalizeLineInstructions('a\r\nb'), 'a\nb');
assert.strictEqual(normalizeLineInstructions(42), '42');
assert.strictEqual(normalizeLineInstructions('x'.repeat(900)).length, LINE_INSTRUCTIONS_MAX);

// Line note without add-ons is kept; add-on note is kept; blank → null.
const lines = resolveServiceLinesFromPayload({
    items: 3,
    serviceLines: [
        { lineNum: 1, items: 2, instructions: ' No starch ', addOns: [] },
        { lineNum: 2, items: 1, addOns: [{ addOnServiceId: 7, items: 1, instructions: ' Gold thread ' }] },
        { lineNum: 3, items: 0, note: 'via note key' },
    ],
});
assert.strictEqual(lines[0].instructions, 'No starch');
assert.deepStrictEqual(lines[0].addOns, []);
assert.strictEqual(lines[1].instructions, null);
assert.strictEqual(lines[1].addOns[0].instructions, 'Gold thread');
assert.strictEqual(lines[2].instructions, 'via note key');

// Legacy flat payload: one line, no note.
const flat = resolveServiceLinesFromPayload({ items: 2, addOns: [{ addOnServiceId: 7, items: 1, instructions: 'x' }] });
assert.strictEqual(flat.length, 1);
assert.strictEqual(flat[0].instructions, null);

console.log('lineInstructions: all tests passed');
