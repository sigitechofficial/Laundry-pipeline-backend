'use strict';

function addOnQty(addon) {
    const parsed = Number(addon && (addon.items ?? addon.qty));
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 1;
}

function addOnName(addon) {
    if (!addon) return 'Add-on';
    const nested = addon.addOnService && addon.addOnService.name;
    const raw = nested || addon.name || 'Add-on';
    const name = String(raw).trim();
    return name || 'Add-on';
}

function addOnInstructions(addon) {
    const raw = addon && addon.instructions;
    if (raw == null) return null;
    const text = String(raw).trim();
    return text || null;
}

function formatAddOnTagPart(addon) {
    const qty = addOnQty(addon);
    const label = `${addOnName(addon)} x${qty}`;
    const instructions = addOnInstructions(addon);
    return instructions ? `${label}: ${instructions}` : label;
}

/**
 * Tag payload used by agent Receipt & Tags (58mm). Names alone are not enough —
 * shop floor needs the per-add-on instruction on the same line.
 */
function buildAddOnsForTag(lineAddOns) {
    const list = (lineAddOns || []).map((addon) => {
        const qty = addOnQty(addon);
        return {
            addOnServiceId: addon.addOnServiceId ?? addon.addOnService?.id ?? null,
            name: addOnName(addon),
            items: qty,
            qty,
            instructions: addOnInstructions(addon),
        };
    });
    const display = list.length ? list.map(formatAddOnTagPart).join(', ') : 'No add-ons';
    return { list, display };
}

function parsePieceList(raw) {
    let v = raw;
    if (typeof v === 'string') {
        try { v = JSON.parse(v); } catch (_) { return null; }
    }
    if (!Array.isArray(v)) return null;
    const out = [...new Set(v.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
    return out.length ? out.sort((a, b) => a - b) : null;
}

/**
 * Add-ons for the tag of piece [pieceNo] (1-based) of a line. An add-on that
 * says which pieces it is on goes only on those pieces (one each); the others
 * (pieces not known) go on every piece of the line, as before.
 */
function addOnsForPiece(lineAddOns, pieceNo) {
    const out = [];
    for (const addon of lineAddOns || []) {
        const plain = addon && typeof addon.get === 'function' ? addon.get({ plain: true }) : addon;
        const pieces = parsePieceList(plain && plain.pieces);
        if (!pieces) {
            out.push(plain);
        } else if (pieces.includes(pieceNo)) {
            out.push({ ...plain, items: 1 });
        }
    }
    return out;
}

/**
 * Add-ons of one line for the tags: its own, plus the row's add-ons that are on
 * no line (they belong to the first line, as in onHoldLineTargetService).
 */
function lineAddOnsForTags(rowAddOns, line, lineIndex, hasSplitLines) {
    const own = (line && line.addOns) || [];
    if (!hasSplitLines) return rowAddOns || [];
    const flat = (rowAddOns || []).filter((a) => a && a.customerSelectedServiceLineId == null);
    return lineIndex === 0 ? [...own, ...flat] : own;
}

module.exports = {
    addOnsForPiece,
    lineAddOnsForTags,
    addOnQty,
    addOnName,
    addOnInstructions,
    formatAddOnTagPart,
    buildAddOnsForTag,
};
