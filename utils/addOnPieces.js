'use strict';

/**
 * Which pieces of an invoice line an add-on is on.
 *
 * customerSelectedServiceAddOns.pieces is a JSON array of 1-based piece numbers inside the
 * add-on's line (e.g. "Wool Trousers ×2": Re-Clean [1], Stain Removal [1,2]). null = not
 * known (older shop app builds, 1-piece lines): the add-on only has a count (`items`).
 *
 * When the shop puts one piece on hold it says which piece (OnHoldConfirmations.targetPieceNo).
 * If the customer says "don't clean", the add-ons on that piece come off with it and the
 * others stay; nobody has to guess.
 *
 * Numbering after a piece comes off: the pieces above it move down by one (piece 3 becomes
 * piece 2) in the line's add-ons and in the other open holds on that line, so the numbers
 * always run 1..line items.
 *
 * Pure functions only (no models), so they can be unit tested without a database.
 */

function toPieceInt(v) {
    const n = Number(v);
    return Number.isInteger(n) && n > 0 ? n : null;
}

/** Read a stored / sent pieces value (array, JSON text, null). Not range-checked. */
function parsePieces(raw) {
    let value = raw;
    if (value == null || value === '') return null;
    if (typeof value === 'string') {
        try {
            value = JSON.parse(value);
        } catch {
            return null;
        }
    }
    if (!Array.isArray(value)) return null;
    const list = [...new Set(value.map(toPieceInt).filter(Boolean))].sort((a, b) => a - b);
    return list.length ? list : null;
}

/**
 * Pieces sent with an add-on, checked against its line: unique whole numbers in
 * 1..lineItems, sorted. Numbers above the line's pieces are dropped (the shop lowered the
 * line's quantity). null when nothing valid is left (stored as "not known").
 */
function normalizePieces(raw, lineItems) {
    const list = parsePieces(raw);
    const max = toPieceInt(lineItems);
    if (!list || !max) return null;
    const inRange = list.filter((p) => p <= max);
    return inRange.length ? inRange : null;
}

/** For storing: JSON text or null. */
function serializePieces(pieces) {
    const list = parsePieces(pieces);
    return list ? JSON.stringify(list) : null;
}

/**
 * The pieces after piece `removedPiece` came off the line: that number goes, higher ones
 * move down by one.
 */
function piecesAfterRemoval(pieces, removedPiece) {
    const list = parsePieces(pieces) || [];
    const gone = toPieceInt(removedPiece);
    if (!gone) return list;
    return list.filter((p) => p !== gone).map((p) => (p > gone ? p - 1 : p));
}

/** A hold's piece number after piece `removedPiece` of the same line came off. */
function pieceNoAfterRemoval(pieceNo, removedPiece) {
    const p = toPieceInt(pieceNo);
    const gone = toPieceInt(removedPiece);
    if (!p || !gone) return p;
    if (p === gone) return null;
    return p > gone ? p - 1 : p;
}

/** Is the add-on on that piece? null when its pieces are not known. */
function isOnPiece(addOn, pieceNo) {
    const list = parsePieces(addOn?.pieces);
    if (!list) return null;
    return list.includes(Number(pieceNo));
}

/** A line of more than one piece where at least one add-on says which pieces. */
function linePiecesKnown(lineItems, addOns) {
    return Number(lineItems) > 1 && (addOns || []).some((a) => parsePieces(a?.pieces) != null);
}

/**
 * The piece a hold is about, when it can be used: the line's add-ons say which pieces
 * and the number is still within the line. Otherwise null (today's rules apply).
 */
function effectivePieceNo(hold, option) {
    const p = toPieceInt(hold?.targetPieceNo);
    if (!p || !option) return null;
    if ((Number(hold?.noOfItems) || 1) !== 1) return null;
    if (p > (Number(option.items) || 0)) return null;
    return linePiecesKnown(option.items, option.addOns) ? p : null;
}

/**
 * What happens to one add-on row when `qty` pieces come off its line.
 * @param {{ addOnServiceId:number, items:number, pieces:any }} addOn
 * @param {{ qty:number, pieceNo?:number|null, ticked?:boolean, newLineItems:number }} ctx
 *   pieceNo  the piece that comes off (known piece); null = not known
 *   ticked   the customer / admin asked to take this add-on off too (unknown piece only)
 * @returns {{ destroy: boolean, items: number, pieces: number[]|null }}
 */
function addOnAfterPieceRemoval(addOn, { qty, pieceNo = null, ticked = false, newLineItems }) {
    const items = Number(addOn?.items) || 0;
    const pieces = parsePieces(addOn?.pieces);
    const gone = toPieceInt(pieceNo);
    if (gone && pieces) {
        // Known pieces: it goes with the piece only when it was on it.
        const left = piecesAfterRemoval(pieces, gone).filter((p) => p <= newLineItems);
        if (!left.length) return { destroy: true, items: 0, pieces: null };
        return { destroy: false, items: left.length, pieces: left };
    }
    // Not known: today's rule. Ticked loses the same pieces; never more than the line.
    let left = ticked ? Math.max(0, items - qty) : items;
    left = Math.min(left, newLineItems);
    if (left <= 0) return { destroy: true, items: 0, pieces: null };
    // Which piece went is not known: the saved pieces stay only while they still fit.
    let keep = pieces ? pieces.filter((p) => p <= newLineItems) : null;
    if (keep && keep.length !== left) keep = null;
    return { destroy: false, items: left, pieces: keep };
}

/**
 * How many units of add-on [addOn] are on piece [pieceNo] of a line of [lineItems] pieces.
 *  - 1-piece line: every unit (a trouser can carry "3x Stain Removal");
 *  - pieces known: 1 on the pieces it is on, 0 on the others;
 *  - pieces not known: 1 when it is on every piece, null when it is on only some (which
 *    ones is not known).
 * Same counts as what comes off the bill when that piece goes back uncleaned
 * (onHoldLineTargetService.addOnUnitsOff).
 */
function unitsOnPiece(addOn, pieceNo, lineItems) {
    const n = Number(lineItems) || 0;
    const items = Number(addOn?.items) || 0;
    if (n <= 1) return Math.max(items, 1);
    const on = isOnPiece(addOn, pieceNo);
    if (on === true) return 1;
    if (on === false) return 0;
    return items >= n ? 1 : null;
}

/**
 * Every piece of the line can be told apart by its add-ons, so the shop can point at one
 * piece and everyone sees exactly what is on it: a 1-piece line, a line whose add-ons say
 * which pieces (an add-on that doesn't is left out, as before), or a line whose add-ons
 * are all on every piece.
 */
function lineAddressable(option) {
    const n = Number(option?.items) || 0;
    if (n < 1) return false;
    if (n === 1) return true;
    const addOns = option?.addOns || [];
    if (linePiecesKnown(n, addOns)) return true;
    return addOns.every((a) => (Number(a?.items) || 0) >= n);
}

/**
 * Per piece of a line: the add-ons on it (with how many units) and what the piece costs
 * with them. Empty when the pieces can't be told apart (lineAddressable).
 * @returns {Array<{ pieceNo:number, addOns:Array<object>, amount:number }>}
 */
function piecesOfLine(option) {
    const n = Number(option?.items) || 0;
    if (!lineAddressable(option)) return [];
    const unit = Number(option.unitPrice) || 0;
    const out = [];
    for (let p = 1; p <= n; p += 1) {
        const addOns = [];
        for (const a of option.addOns || []) {
            const units = unitsOnPiece(a, p, n);
            if (!units) continue;
            addOns.push({
                addOnServiceId: Number(a.addOnServiceId),
                name: a.name || null,
                price: Number(a.price) || 0,
                units,
            });
        }
        const amount = unit + addOns.reduce((s, a) => s + a.price * a.units, 0);
        out.push({ pieceNo: p, addOns, amount: round2(amount) });
    }
    return out;
}

function round2(v) {
    return Math.round((Number(v) || 0) * 100) / 100;
}

module.exports = {
    parsePieces,
    normalizePieces,
    serializePieces,
    piecesAfterRemoval,
    pieceNoAfterRemoval,
    isOnPiece,
    linePiecesKnown,
    effectivePieceNo,
    addOnAfterPieceRemoval,
    unitsOnPiece,
    lineAddressable,
    piecesOfLine,
    round2,
};
