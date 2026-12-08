'use strict';

/**
 * Add-ons per piece: which pieces of a line an add-on is on, and what a hold on one known
 * piece takes off (utils/addOnPieces.js, services/Agent/onHoldLineTargetService.js).
 * Loads no models (runs without config/config.json).
 *   node tests/addOnPieces.test.js
 */

const assert = require('assert');
const P = require('../utils/addOnPieces');
const { normalizeLineAddOns, resolveServiceLinesFromPayload } = require('../utils/invoiceLineTotals');
const T = require('../services/Agent/onHoldLineTargetService');

// ── Pieces validation ─────────────────────────────────────────────────────────
assert.deepStrictEqual(P.parsePieces('[2,1,2]'), [1, 2]);
assert.deepStrictEqual(P.parsePieces([3, '1', 0, -1, 1.5, 'x']), [1, 3]);
assert.strictEqual(P.parsePieces(null), null);
assert.strictEqual(P.parsePieces('nope'), null);
assert.strictEqual(P.parsePieces([]), null);
assert.deepStrictEqual(P.normalizePieces([1, 2, 3], 2), [1, 2], 'pieces above the line are dropped');
assert.strictEqual(P.normalizePieces([3], 2), null, 'nothing valid left = not known');
assert.strictEqual(P.serializePieces([2, 1]), '[1,2]');
assert.strictEqual(P.serializePieces(null), null);

// Invoice save: items = number of pieces when pieces are sent.
let addOns = normalizeLineAddOns(
    [
        { addOnServiceId: 7, items: 5, pieces: [1] },
        { addOnServiceId: 8, items: 1, pieces: [2, 1, 1] },
        { addOnServiceId: 9, items: 1 }, // older app build: no pieces
        { addOnServiceId: 10, items: 1, pieces: [4] }, // past the line: not known, items as sent
    ],
    2
);
assert.deepStrictEqual(addOns.map((a) => [a.addOnServiceId, a.items, a.pieces]), [
    [7, 1, [1]],
    [8, 2, [1, 2]],
    [9, 1, null],
    [10, 1, null],
]);
// Without the line's pieces (legacy callers) nothing changes.
assert.deepStrictEqual(normalizeLineAddOns([{ addOnServiceId: 7, items: 2, pieces: [1] }])[0].items, 2);
const lines = resolveServiceLinesFromPayload({
    items: 3,
    serviceLines: [
        { lineNum: 1, items: 2, addOns: [{ addOnServiceId: 7, items: 1, pieces: [2] }] },
        { lineNum: 2, items: 1, addOns: [{ addOnServiceId: 8, items: 1 }] },
    ],
});
assert.deepStrictEqual(lines[0].addOns[0].pieces, [2]);
assert.strictEqual(lines[1].addOns[0].pieces, null);
// Flat (legacy) payload: pieces not known.
assert.strictEqual(resolveServiceLinesFromPayload({ items: 2, addOnServiceIds: [7] })[0].addOns[0].pieces, null);

// ── Renumbering ───────────────────────────────────────────────────────────────
assert.deepStrictEqual(P.piecesAfterRemoval([1, 2, 3], 2), [1, 2]);
assert.deepStrictEqual(P.piecesAfterRemoval([3], 1), [2]);
assert.deepStrictEqual(P.piecesAfterRemoval([1], 1), []);
assert.strictEqual(P.pieceNoAfterRemoval(3, 1), 2);
assert.strictEqual(P.pieceNoAfterRemoval(1, 2), 1);
assert.strictEqual(P.pieceNoAfterRemoval(2, 2), null);
assert.strictEqual(T.renumberedPiece(3, 1, { items: 2 }), 2);
assert.strictEqual(T.renumberedPiece(3, 1, { items: 1 }), null, 'past the end of the line now');

// ── Wool Trousers ×2: Re-Clean on piece 1, Stain Removal on both ─────────────
const reClean = { addOnServiceId: 7, name: 'Re-Clean', items: 1, price: 4, pieces: [1] };
const stain = { addOnServiceId: 8, name: 'Stain Removal', items: 2, price: 3, pieces: [1, 2] };
const line = () =>
    T.finishOption({
        serviceId: 1,
        subCategoryId: 50,
        itemName: 'Wool Trousers',
        unitPrice: 10,
        targetServiceRowId: 100,
        targetLineNum: 1,
        items: 2,
        addOns: [{ ...reClean }, { ...stain }],
        repairItems: [],
    });
const opt = line();
assert.strictEqual(opt.piecesKnown, true);
assert.deepStrictEqual(opt.pieces, [
    { pieceNo: 1, addOns: [{ addOnServiceId: 7, name: 'Re-Clean', price: 4, units: 1 }, { addOnServiceId: 8, name: 'Stain Removal', price: 3, units: 1 }], amount: 17 },
    { pieceNo: 2, addOns: [{ addOnServiceId: 8, name: 'Stain Removal', price: 3, units: 1 }], amount: 13 },
]);
assert.strictEqual(opt.label, 'Wool Trousers ×2 · Re-Clean (piece 1), Stain Removal');

// Removal of piece 1: Re-Clean goes, one Stain Removal goes, numbers move down.
const after = (a, pieceNo, extra = {}) => P.addOnAfterPieceRemoval(a, { qty: 1, pieceNo, newLineItems: 1, ...extra });
assert.deepStrictEqual(after(reClean, 1), { destroy: true, items: 0, pieces: null });
assert.deepStrictEqual(after(stain, 1), { destroy: false, items: 1, pieces: [1] });
// Removal of piece 2: Re-Clean stays on piece 1, Stain Removal loses one.
assert.deepStrictEqual(after(reClean, 2), { destroy: false, items: 1, pieces: [1] });
assert.deepStrictEqual(after(stain, 2), { destroy: false, items: 1, pieces: [1] });
// 3 pieces, Re-Clean on piece 3, piece 1 comes off: Re-Clean is now on piece 2.
assert.deepStrictEqual(
    P.addOnAfterPieceRemoval({ items: 1, pieces: [3] }, { qty: 1, pieceNo: 1, newLineItems: 2 }),
    { destroy: false, items: 1, pieces: [2] }
);
// Legacy (piece not known): today's rule — ticked loses the pieces, others capped to the line.
assert.deepStrictEqual(after({ items: 1, pieces: null }, null), { destroy: false, items: 1, pieces: null });
assert.deepStrictEqual(after({ items: 1, pieces: null }, null, { ticked: true }), { destroy: true, items: 0, pieces: null });
assert.deepStrictEqual(after({ items: 2, pieces: null }, null), { destroy: false, items: 1, pieces: null });
// Hold without a piece on a line with pieces: which piece went is not known, so a
// partial add-on keeps its count but no longer claims piece numbers.
assert.deepStrictEqual(
    P.addOnAfterPieceRemoval({ items: 1, pieces: [3] }, { qty: 1, pieceNo: null, newLineItems: 2 }),
    { destroy: false, items: 1, pieces: null }
);

// ── What the apps see for a hold ──────────────────────────────────────────────
const hold = (extra = {}) => ({
    id: 1,
    noOfItems: 1,
    deleted: false,
    targetServiceRowId: 100,
    targetLineNum: 1,
    targetSignature: JSON.stringify(opt.signature),
    ...extra,
});

// Piece 1 known: both add-ons come off with it; nothing to tick (5.0.10 shows no checkbox).
let d = T.describeHold(hold({ targetPieceNo: 1 }), [line()]);
assert.strictEqual(d.lineStatus, 'ok');
assert.strictEqual(d.pieceKnown, true);
assert.strictEqual(d.targetPieceNo, 1);
assert.strictEqual(d.pieceCount, 2);
assert.deepStrictEqual(d.target.addOns.map((a) => [a.name, a.coversAllPieces, a.removable]), [
    ['Re-Clean', true, false],
    ['Stain Removal', true, false],
]);
assert.deepStrictEqual(d.pieceAddOns.map((a) => a.name), ['Re-Clean', 'Stain Removal']);
assert.deepStrictEqual(d.otherPiecesAddOns, []);
assert.strictEqual(d.amountOff, 17);
assert.ok(d.target.addOns.every((a) => a.removable === false));
assert.deepStrictEqual(d.lineOptions[0].addOns.map((a) => a.name), ['Re-Clean', 'Stain Removal']);

// Piece 2 known: Re-Clean is on piece 1 only — left out, stays on the bill.
d = T.describeHold(hold({ targetPieceNo: 2 }), [line()]);
assert.deepStrictEqual(d.target.addOns.map((a) => [a.name, a.coversAllPieces, a.removable]), [['Stain Removal', true, false]]);
assert.deepStrictEqual(d.otherPiecesAddOns.map((a) => [a.name, a.pieces]), [['Re-Clean', [1]]]);
assert.strictEqual(d.amountOff, 13);

// Legacy hold (no piece): exactly today's payload — Re-Clean can be ticked.
d = T.describeHold(hold(), [line()]);
assert.strictEqual(d.pieceKnown, false);
assert.strictEqual(d.targetPieceNo, null);
assert.deepStrictEqual(d.target.addOns.map((a) => [a.name, a.coversAllPieces, a.removable]), [
    ['Re-Clean', false, true],
    ['Stain Removal', true, false],
]);
assert.strictEqual(d.amountOff, 13, 'item + Stain Removal; Re-Clean only when ticked');
assert.strictEqual(T.describeHold(hold({ removeAddOnIds: '[7]' }), [line()]).amountOff, 17);
// A piece number on a line whose add-ons don't say which pieces: today's rules.
const plain = T.finishOption({ ...line(), addOns: [{ ...reClean, pieces: null }, { ...stain, pieces: null }] });
d = T.describeHold(hold({ targetPieceNo: 1, targetSignature: JSON.stringify(plain.signature) }), [plain]);
assert.strictEqual(d.pieceKnown, false);
assert.deepStrictEqual(d.target.addOns.map((a) => a.removable), [true, false]);
// Piece past the end of the line (invoice edited): not known.
assert.strictEqual(T.describeHold(hold({ targetPieceNo: 3 }), [line()]).pieceKnown, false);
// Dealt with: piece info from the saved line.
d = T.describeHold(hold({ targetPieceNo: 1, deleted: true }), [line()]);
assert.strictEqual(d.lineStatus, 'done');
assert.strictEqual(d.pieceKnown, true);
assert.strictEqual(d.amountOff, 17);

// Item on two lines. The shop picked the piece, so the line is known: no
// "which one should we send back?" question. Without a piece it is still asked.
const second = T.finishOption({ ...line(), targetLineNum: 2, items: 1, addOns: [] });
d = T.describeHold(hold({ targetPieceNo: 2 }), [line(), second]);
assert.strictEqual(d.pieceKnown, true);
assert.strictEqual(d.hasChoice, false);
assert.strictEqual(d.needsLineChoice, false);
assert.strictEqual(d.lineOptions.length, 2);
assert.strictEqual(T.describeHold(hold(), [line(), second]).hasChoice, true);
// Piece past the end of the line (invoice edited): not known, so ask again.
assert.strictEqual(T.describeHold(hold({ targetPieceNo: 3 }), [line(), second]).hasChoice, true);

// ── Choosing a piece ──────────────────────────────────────────────────────────
let cols = T.targetColumns({ targetServiceRowId: 100, targetLineNum: 1, targetPieceNo: 2 }, [line()], 1);
assert.strictEqual(cols.targetPieceNo, 2);
assert.strictEqual(T.targetColumns({ targetServiceRowId: 100, targetLineNum: 1 }, [line()], 1).targetPieceNo, null);
assert.throws(() => T.targetColumns({ targetServiceRowId: 100, targetLineNum: 1, targetPieceNo: 3 }, [line()], 1), (e) => e.code === 'PIECE_NOT_FOUND');
assert.throws(() => T.targetColumns({ targetServiceRowId: 100, targetLineNum: 1, targetPieceNo: 1 }, [line()], 2), (e) => e.code === 'PIECE_ONE_ONLY');
const held = T.heldPiecesByOption([
    { id: 5, deleted: false, targetServiceRowId: 100, targetLineNum: 1, targetPieceNo: 1 },
    { id: 6, deleted: true, targetServiceRowId: 100, targetLineNum: 1, targetPieceNo: 2 },
]);
assert.deepStrictEqual([...held.get('100:1')], [1]);
assert.throws(
    () => T.targetColumns({ targetServiceRowId: 100, targetLineNum: 1, targetPieceNo: 1 }, [line()], 1, 1, 'shop', held),
    (e) => e.code === 'PIECE_TAKEN'
);
// Two holds on the same line, different pieces: fine.
assert.strictEqual(T.targetColumns({ targetServiceRowId: 100, targetLineNum: 1, targetPieceNo: 2 }, [line()], 1, 1, 'shop', held).targetPieceNo, 2);
assert.strictEqual(T.heldPiecesByOption([{ id: 5, deleted: false, targetServiceRowId: 100, targetLineNum: 1, targetPieceNo: 1 }], 5).size, 0);

// Changing the line: piece kept on the same line, dropped on another, explicit wins.
const h = { targetServiceRowId: 100, targetLineNum: 1, targetPieceNo: 2 };
assert.deepStrictEqual(T.pieceForChoice(h, { targetServiceRowId: 100, targetLineNum: 1 }, 100, 1), { explicit: false, value: 2 });
assert.deepStrictEqual(T.pieceForChoice(h, { targetServiceRowId: 101 }, 101, null), { explicit: false, value: null });
assert.deepStrictEqual(T.pieceForChoice(h, { targetPieceNo: 1 }, 100, 1), { explicit: true, value: 1 });
assert.deepStrictEqual(T.pieceForChoice(h, { targetPieceNo: null }, 100, 1), { explicit: true, value: null });

console.log('addOnPieces.test.js: ok');
