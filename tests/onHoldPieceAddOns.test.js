'use strict';
/**
 * On-hold: the shop points at one piece and everyone sees only that piece's add-ons
 * (with how many units), never every line of the item.
 *   node tests/onHoldPieceAddOns.test.js
 */
const assert = require('assert');
const P = require('../utils/addOnPieces');
const T = require('../services/Agent/onHoldLineTargetService');

const stain = (items, pieces = null) => ({ addOnServiceId: 1, name: 'Stain Removal', items, price: 3, pieces });
const reProof = (items, pieces = null) => ({ addOnServiceId: 2, name: 'Re-Proof', items, price: 4, pieces });
const crease = (items, pieces = null) => ({ addOnServiceId: 3, name: 'Crease', items, price: 2, pieces });

const line = (lineNum, items, addOns) => ({
    serviceId: 2, subCategoryId: 2, itemName: 'Wool Trousers', unitPrice: 9,
    targetServiceRowId: 10, rowItems: 0, targetLineNum: lineNum, items, addOns, repairItems: [],
});
const holdOn = (o, extra = {}) => ({
    id: 1, noOfItems: 1, deleted: false,
    targetServiceRowId: o.targetServiceRowId, targetLineNum: o.targetLineNum,
    targetSignature: JSON.stringify(o.signature), ...extra,
});

// ── unitsOnPiece / lineAddressable ───────────────────────────────────────────
assert.strictEqual(P.unitsOnPiece(stain(3), 1, 1), 3, '1-piece line: every unit is on the piece');
assert.strictEqual(P.unitsOnPiece(stain(1, [2]), 1, 2), 0);
assert.strictEqual(P.unitsOnPiece(stain(1, [2]), 2, 2), 1);
assert.strictEqual(P.unitsOnPiece(stain(2), 1, 2), 1, 'on every piece: one each');
assert.strictEqual(P.unitsOnPiece(stain(1), 1, 2), null, 'on some pieces, not known which');
assert.strictEqual(P.lineAddressable(line(1, 1, [stain(3)])), true);
assert.strictEqual(P.lineAddressable(line(1, 3, [stain(3), crease(3)])), true, 'same pieces');
assert.strictEqual(P.lineAddressable(line(1, 2, [stain(1, [2])])), true, 'pieces known');
assert.strictEqual(P.lineAddressable(line(1, 3, [stain(1)])), false, 'partial, pieces not known');
assert.strictEqual(P.lineAddressable(line(1, 0, [])), false);

// ── The reported case: the same item on separate 1-piece lines ───────────────
// Wool Trousers ×1 + Stain Removal ×2 + Re-Proof, ×1 + Crease, ×2 plain.
const opts = T.finishOptions([
    line(1, 1, [stain(2), reProof(1)]),
    line(2, 1, [crease(1)]),
    line(3, 2, []),
]);
assert.deepStrictEqual(opts.map((o) => [o.itemPieceFrom, o.itemPieceCount]), [[1, 4], [2, 4], [3, 4]]);
assert.strictEqual(opts[0].label, 'Wool Trousers ×1 · Stain Removal ×2, Re-Proof', 'label shows the units');
assert.deepStrictEqual(opts[0].pieces, [{
    pieceNo: 1,
    addOns: [
        { addOnServiceId: 1, name: 'Stain Removal', price: 3, units: 2 },
        { addOnServiceId: 2, name: 'Re-Proof', price: 4, units: 1 },
    ],
    amount: 19,
}]);

let d = T.describeHold(holdOn(opts[1]), opts);
assert.strictEqual(d.hasChoice, false, 'the shop chose the trouser: the customer is not asked which one');
assert.deepStrictEqual(d.heldPiece, {
    linePieceNo: 1, lineItems: 1, itemPieceNo: 2, itemPieceCount: 4,
    addOns: [{ addOnServiceId: 3, name: 'Crease', price: 2, units: 1 }],
    amount: 11,
});
assert.strictEqual(d.amountOff, 11);

d = T.describeHold(holdOn(opts[0]), opts);
assert.strictEqual(d.heldPiece.itemPieceNo, 1);
assert.deepStrictEqual(d.heldPiece.addOns.map((a) => [a.name, a.units]), [['Stain Removal', 2], ['Re-Proof', 1]]);
assert.strictEqual(d.heldPiece.amount, 19, '9 + 2 × 3 + 4');
assert.strictEqual(d.amountOff, 19);

// A plain 2-piece line, piece named: piece 4 of 4, no add-ons.
d = T.describeHold(holdOn(opts[2], { targetPieceNo: 2 }), opts);
assert.strictEqual(d.hasChoice, false);
assert.strictEqual(d.heldPiece.itemPieceNo, 4);
assert.deepStrictEqual(d.heldPiece.addOns, []);
assert.strictEqual(d.heldPiece.amount, 9);
// Not named (older shop app): both pieces are the same, so it is still known what comes off.
d = T.describeHold(holdOn(opts[2]), opts);
assert.strictEqual(d.hasChoice, false);
assert.strictEqual(d.heldPiece.itemPieceNo, null);
assert.strictEqual(d.heldPiece.amount, 9);

// ── A line whose add-ons say which pieces ─────────────────────────────────────
const known = T.finishOptions([
    line(1, 2, [{ ...reProof(1, [1]) }, stain(2, [1, 2])]),
    line(2, 1, [crease(1)]),
]);
d = T.describeHold(holdOn(known[0], { targetPieceNo: 2 }), known);
assert.strictEqual(d.hasChoice, false);
assert.deepStrictEqual(d.heldPiece.addOns.map((a) => [a.name, a.units]), [['Stain Removal', 1]], 'only piece 2 add-ons');
assert.strictEqual(d.heldPiece.itemPieceNo, 2);
assert.strictEqual(d.heldPiece.amount, 12);
assert.strictEqual(d.amountOff, 12);
assert.deepStrictEqual(d.pieceAddOns.map((a) => [a.name, a.units]), [['Stain Removal', 1]]);
// No piece named on that line: the customer is still asked (pieces differ).
d = T.describeHold(holdOn(known[0]), known);
assert.strictEqual(d.heldPiece, null);
assert.strictEqual(d.hasChoice, true);

// ── Add-on on some pieces, not known which: as before (ticks, choice) ─────────
const unknown = T.finishOptions([line(1, 3, [stain(1)]), line(2, 1, [])]);
assert.deepStrictEqual(unknown[0].pieces, []);
d = T.describeHold(holdOn(unknown[0]), unknown);
assert.strictEqual(d.heldPiece, null);
assert.strictEqual(d.hasChoice, true);
assert.deepStrictEqual(d.target.addOns.map((a) => a.removable), [true]);

// ── Legacy hold with no line saved: the customer still chooses ───────────────
d = T.describeHold({ id: 9, noOfItems: 1, deleted: false }, opts);
assert.strictEqual(d.lineStatus, 'unset');
assert.strictEqual(d.heldPiece, null);
assert.strictEqual(d.hasChoice, true);

// ── Several pieces in one hold: no single piece ──────────────────────────────
d = T.describeHold(holdOn(opts[2], { noOfItems: 2 }), opts);
assert.strictEqual(d.heldPiece, null);

// ── Dealt with: the piece is still shown from what was chosen ────────────────
d = T.describeHold(holdOn(opts[0], { deleted: true }), []);
assert.strictEqual(d.lineStatus, 'done');
assert.strictEqual(d.heldPiece.itemPieceNo, 1);
assert.deepStrictEqual(d.heldPiece.addOns.map((a) => [a.name, a.units]), [['Stain Removal', 2], ['Re-Proof', 1]]);

// ── What the apps show per piece always equals what comes off the bill ───────
for (const list of [opts, known]) {
    for (const o of list) {
        for (const p of o.pieces) {
            const pieceNo = P.effectivePieceNo({ targetPieceNo: p.pieceNo, noOfItems: 1 }, o);
            assert.strictEqual(p.amount, T.amountOffFor(o, 1, pieceNo, []), `${o.label} piece ${p.pieceNo}`);
        }
    }
}

// ── Invoice edited after the hold: never jump to a different garment ─────────
// Wool ×1 + Stain | ×3 + Stain on pieces 1, 3 | ×2 plain. Hold on line 2 piece 1.
{
    const before = T.finishOptions([line(1, 1, [stain(1)]), line(2, 3, [stain(2, [1, 3])]), line(3, 2, [])]);
    const h = holdOn(before[1], { targetPieceNo: 1 });
    // The shop adds Crease to line 2: line 1 still has only Stain but is a 1-piece line.
    const edited = T.finishOptions([line(1, 1, [stain(1)]), line(2, 3, [stain(2, [1, 3]), crease(1, [1])]), line(3, 2, [])]);
    const r = T.resolveTarget(h, edited);
    assert.strictEqual(r.status, 'changed', 'held line changed: ask, do not move to line 1');
    assert.strictEqual(r.option.targetLineNum, 2);
    // Line 1 removed: the held line is renumbered to line 1 and found again.
    const renum = T.finishOptions([line(1, 3, [stain(2, [1, 3])]), line(2, 2, [])]);
    const r2 = T.resolveTarget(h, renum);
    assert.strictEqual(r2.status, 'ok');
    assert.strictEqual(r2.option.targetLineNum, 1);
    // Only the pieces of the add-on moved: still the same line.
    const moved = T.finishOptions([line(1, 1, [stain(1)]), line(2, 3, [stain(2, [2, 3])]), line(3, 2, [])]);
    assert.strictEqual(T.resolveTarget(h, moved).status, 'ok');
    assert.strictEqual(T.resolveTarget(h, moved).option.targetLineNum, 2);
}

console.log('onHoldPieceAddOns.test.js: ok');
