'use strict';

/**
 * What one on-hold "don't clean" took off the bill: the item's pieces at their price and
 * the add-ons that went with them. Saved on the hold (removedPieces / removedAmount /
 * removedDetail) and read back for the admin payment breakdown.
 */

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * @param {object} option the invoice line as it was just before the removal
 *                        (onHoldLineTargetService.loadLineOptions)
 * @param {number} removed pieces actually taken off
 * @param {number|null} pieceNo the piece of that line (null = not known)
 * @param {number[]} removeIds add-ons the customer / admin ticked to remove too
 * @param {{ addOnsForHold: Function, addOnUnitsOff: Function }} rules
 */
function buildRemovalRecord(option, removed, pieceNo, removeIds, rules, extra = {}) {
    const pieces = Math.max(0, Number(removed) || 0);
    const unitPrice = round2(option?.unitPrice);
    const n = pieceNo ? Math.min(1, pieces) : pieces;
    const itemAmount = round2(unitPrice * pieces);
    const addOns = [];
    if (option && n > 0) {
        for (const a of rules.addOnsForHold(option, pieceNo)) {
            const units = rules.addOnUnitsOff(option, a, n, removeIds || []);
            if (!units) continue;
            const price = round2(a.price);
            addOns.push({ name: a.name || 'Add-on', price, units, amount: round2(price * units) });
        }
    }
    const amount = round2(itemAmount + addOns.reduce((s, a) => s + a.amount, 0));
    return {
        itemName: option?.itemName || null,
        unitPrice,
        pieces,
        pieceNo: pieceNo || null,
        pieceCount: option ? Number(option.items) || null : null,
        itemAmount,
        addOns,
        amount,
        source: 'line',
        ...extra,
    };
}

/** Pieces from an older app's hold (no line saved): plain price, no add-ons. */
function legacyRemovalRecord({ itemName, unitPrice, pieces }) {
    const p = Math.max(0, Number(pieces) || 0);
    const price = round2(unitPrice);
    return {
        itemName: itemName || null,
        unitPrice: price,
        pieces: p,
        pieceNo: null,
        pieceCount: null,
        itemAmount: round2(price * p),
        addOns: [],
        amount: round2(price * p),
        source: 'legacy',
    };
}

/** Columns to save on the hold. */
function removalColumns(record) {
    return {
        removedPieces: record.pieces,
        removedAmount: record.amount,
        removedDetail: JSON.stringify(record),
    };
}

/** The saved record, or null (removed before records were kept / not removed). */
function readRemovalRecord(row) {
    const r = row || {};
    if (r.removedDetail == null && r.removedAmount == null) return null;
    let detail = null;
    if (typeof r.removedDetail === 'string') {
        try { detail = JSON.parse(r.removedDetail); } catch (e) { detail = null; }
    } else if (r.removedDetail && typeof r.removedDetail === 'object') {
        detail = r.removedDetail;
    }
    const out = detail || {};
    return {
        itemName: out.itemName || null,
        unitPrice: round2(out.unitPrice),
        pieces: Number(r.removedPieces ?? out.pieces) || 0,
        pieceNo: out.pieceNo || null,
        pieceCount: out.pieceCount || null,
        itemAmount: round2(out.itemAmount),
        addOns: Array.isArray(out.addOns) ? out.addOns : [],
        amount: round2(r.removedAmount ?? out.amount),
        source: out.source || 'line',
    };
}

module.exports = { buildRemovalRecord, legacyRemovalRecord, removalColumns, readRemovalRecord, round2 };
