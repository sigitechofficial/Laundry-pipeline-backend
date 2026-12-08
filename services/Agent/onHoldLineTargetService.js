/**
 * Which invoice line an on-hold is about.
 *
 * An item can be on the invoice more than once (e.g. "Wool Trousers ×2 + Re-Proof, Crease"
 * and "Wool Trousers ×1 + Medium Repair"). The shop picks the line when it puts pieces on
 * hold, the customer / admin can change it, and the removal takes pieces off that line only.
 *
 * Split line ids change on every invoice save (utils/invoiceLineTotals.js rebuilds them), so
 * a hold keeps the service row id (stable), the line number and a signature of the line
 * (quantity + add-ons). After an invoice edit the line is found again by that signature; when
 * it can't be found the hold is flagged and nothing is removed until someone chooses.
 */
// Models load when a query runs, so the pure parts (resolveTarget, targetColumns,
// describeHold) can be unit tested without a database (tests/addOnPieces.test.js).
const models = () => require("../../models");
const pieceRules = require("../../utils/addOnPieces");

const CHOSEN_BY = ["auto", "shop", "customer", "admin"];

const toInt = (v) => {
    const n = Number(v);
    return Number.isInteger(n) && n > 0 ? n : null;
};
const keyOf = (serviceId, subCategoryId) => `${Number(serviceId)}:${Number(subCategoryId)}`;
const optionIdOf = (rowId, lineNum) => `${Number(rowId)}:${Number(lineNum) || 0}`;

function parseJson(raw, fallback) {
    if (raw == null || raw === "") return fallback;
    if (typeof raw === "object") return raw;
    try {
        return JSON.parse(raw);
    } catch {
        return fallback;
    }
}

function parseAddOnIds(raw) {
    const list = parseJson(raw, []);
    return Array.isArray(list) ? [...new Set(list.map(toInt).filter(Boolean))] : [];
}

/**
 * Which add-ons a line has, as compared between saves. Quantities and notes are left
 * out: they change when an earlier hold on the same line takes pieces off, or when the
 * shop edits a note, and the line is still the same line.
 */
function addOnShape(addOns) {
    return [...new Set((addOns || []).map((a) => Number(a.addOnServiceId)))]
        .sort((a, b) => a - b)
        .join(",");
}

/** Add-on units per add-on id ("60:2,62:1"); the add-on side of a line's size. */
function addOnUnits(addOns) {
    const units = new Map();
    for (const a of addOns || []) {
        const id = Number(a.addOnServiceId);
        units.set(id, (units.get(id) || 0) + (Number(a.items) || 0));
    }
    return [...units.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([id, n]) => `${id}:${n}`)
        .join(",");
}

/**
 * Is `option` the line a signature was taken from, now under another line number?
 * Same quantity and the same add-on units. Old signatures without these parts match.
 */
function sameContent(option, sig) {
    if (!sig) return true;
    if (sig.items != null && Number(option.items) !== Number(sig.items)) return false;
    if (!Array.isArray(sig.shapeIds) && Array.isArray(sig.addOns) && sig.addOns.some((a) => a.items != null)) {
        if (addOnUnits(option.addOns) !== addOnUnits(sig.addOns)) return false;
    }
    return true;
}

function signatureOf(option) {
    return {
        rowId: option.targetServiceRowId,
        lineNum: option.targetLineNum,
        items: option.items,
        label: option.label || null,
        addOns: (option.addOns || []).map((a) => ({
            addOnServiceId: a.addOnServiceId,
            name: a.name || null,
            items: a.items,
            pieces: a.pieces || null,
            price: a.price,
        })),
        unitPrice: option.unitPrice,
        repairItemIds: (option.repairItems || []).map((r) => r.id),
        // Where the line's pieces sit among all pieces of the item (display only).
        itemPieceFrom: option.itemPieceFrom ?? null,
        itemPieceCount: option.itemPieceCount ?? null,
    };
}

/**
 * Every line of the booking's active invoice that a hold can point to, per item key.
 * @param {number} bookingId
 * @param {{ keys?: string[] }} [opts]
 * @returns {Promise<Map<string, Array<object>>>} "serviceId:subCategoryId" → options
 */
async function loadLineOptions(bookingId, { keys = null } = {}) {
    const {
        customerSelectedService,
        customerSelectedServiceLine,
        customerSelectedServiceAddOn,
        customerSelectedRepairItem,
        customerSelectedRepairItemOption,
        addOnServices,
        subCategories,
    } = models();
    const wanted = Array.isArray(keys) ? new Set(keys) : null;
    const rows = await customerSelectedService.findAll({
        where: { bookingId, status: true },
        attributes: ["id", "serviceId", "subCategoryId", "categoryId", "items", "categoryPrice"],
        include: subCategories
            ? [{ model: subCategories, attributes: ["id", "name"], required: false, paranoid: false }]
            : [],
        order: [["id", "ASC"]],
    });
    const active = rows.filter(
        (r) => r.subCategoryId != null && (!wanted || wanted.has(keyOf(r.serviceId, r.subCategoryId)))
    );
    const byKey = new Map();
    if (active.length === 0) return byKey;

    const rowIds = active.map((r) => r.id);
    const [splits, addOns, repairs] = await Promise.all([
        customerSelectedServiceLine.findAll({
            where: { customerSelectedServiceId: rowIds },
            order: [["lineNum", "ASC"], ["id", "ASC"]],
        }),
        customerSelectedServiceAddOn.findAll({
            where: { customerSelectedServiceId: rowIds },
            include: addOnServices
                ? [{ model: addOnServices, as: "addOnService", attributes: ["id", "name"], required: false, paranoid: false }]
                : [],
            order: [["id", "ASC"]],
        }),
        customerSelectedRepairItem
            ? customerSelectedRepairItem.findAll({
                  where: { bookingId, customerSelectedServiceId: rowIds },
                  include: customerSelectedRepairItemOption
                      ? [{ model: customerSelectedRepairItemOption, as: "options", required: false }]
                      : [],
                  order: [["id", "ASC"]],
              })
            : [],
    ]);

    const addOnJson = (a) => ({
        addOnServiceId: Number(a.addOnServiceId),
        name: a.addOnService?.name || null,
        items: Number(a.items) || 0,
        price: Number(a.price) || 0,
        instructions: a.instructions || null,
        // Which pieces of the line it is on (null = not known).
        pieces: pieceRules.parsePieces(a.pieces),
    });

    for (const row of active) {
        const key = keyOf(row.serviceId, row.subCategoryId);
        const rowSplits = splits.filter((s) => Number(s.customerSelectedServiceId) === row.id);
        const rowAddOns = addOns.filter((a) => Number(a.customerSelectedServiceId) === row.id);
        const rowRepairs = repairs
            .filter((r) => Number(r.customerSelectedServiceId) === row.id)
            .map((r) => ({
                id: r.id,
                garmentName: r.garmentName,
                quantity: Number(r.quantity) || 1,
                instruction: r.instruction || null,
                options: (r.options || []).map((o) => o.optionName).filter(Boolean),
            }));
        const base = {
            serviceId: Number(row.serviceId),
            subCategoryId: Number(row.subCategoryId),
            categoryId: row.categoryId != null ? Number(row.categoryId) : null,
            itemName: row.subCategory?.name || null,
            unitPrice: Number(row.categoryPrice) || 0,
            targetServiceRowId: row.id,
            rowItems: Number(row.items) || 0,
        };
        const list = byKey.get(key) || [];
        if (rowSplits.length === 0) {
            list.push({
                ...base,
                targetLineNum: null,
                items: Number(row.items) || 0,
                addOns: rowAddOns.filter((a) => a.customerSelectedServiceLineId == null).map(addOnJson),
                repairItems: rowRepairs,
            });
        } else {
            const flat = rowAddOns.filter((a) => a.customerSelectedServiceLineId == null).map(addOnJson);
            rowSplits.forEach((s, i) => {
                list.push({
                    ...base,
                    targetLineNum: Number(s.lineNum) || i + 1,
                    items: Number(s.items) || 0,
                    addOns: [
                        ...rowAddOns
                            .filter((a) => Number(a.customerSelectedServiceLineId) === s.id)
                            .map(addOnJson),
                        ...(i === 0 ? flat : []),
                    ],
                    // Garments belong to the row; show them on its only line.
                    repairItems: rowSplits.length === 1 ? rowRepairs : [],
                });
            });
        }
        byKey.set(key, list);
    }

    for (const list of byKey.values()) finishOptions(list);
    return byKey;
}

/**
 * Finish the lines of one item. Pieces are numbered across all its lines, in invoice
 * order (as on the garment tags): "Wool Trousers ×1 + Stain Removal" then "×2" are
 * pieces 1, 2 and 3 of 3.
 */
function finishOptions(list) {
    const count = list.reduce((s, o) => s + (Number(o.items) || 0), 0);
    let from = 1;
    for (const o of list) {
        o.itemPieceFrom = from;
        o.itemPieceCount = count;
        from += Number(o.items) || 0;
        finishOption(o);
    }
    return list;
}

/** Id, piece list, label and signature of a line option (also used by the tests). */
function finishOption(o) {
    o.optionId = optionIdOf(o.targetServiceRowId, o.targetLineNum);
    o.piecesKnown = pieceRules.linePiecesKnown(o.items, o.addOns);
    // Every piece can be told apart by its add-ons: the shop points at one piece.
    o.pieceAddressable = pieceRules.lineAddressable(o);
    o.pieces = pieceRules.piecesOfLine(o);
    o.label = optionLabel(o);
    o.signature = signatureOf(o);
    return o;
}

function optionLabel(o) {
    const parts = [`${o.itemName || "Item"} ×${o.items}`];
    const extras = o.addOns.map((a) => {
        const name = a.name || "Add-on";
        // One on every piece: the name alone.
        if (!a.items || a.items === o.items) return name;
        // "Re-Clean (piece 1)" when the pieces are known.
        if (a.pieces && o.items > 1) {
            return `${name} (piece${a.pieces.length > 1 ? "s" : ""} ${a.pieces.join(", ")})`;
        }
        // "Stain Removal ×3" (more than one per piece, or on only some pieces).
        return `${name} ×${a.items}`;
    });
    for (const r of o.repairItems) {
        extras.push(r.options.length ? `${r.garmentName}: ${r.options.join(", ")}` : r.garmentName);
    }
    if (extras.length) parts.push(extras.join(", "));
    return parts.join(" · ");
}

/** Pieces other pending holds already claim from each line. */
function claimedByOption(holds, excludeId = null) {
    const claimed = new Map();
    for (const h of holds) {
        if (excludeId != null && Number(h.id) === Number(excludeId)) continue;
        if (h.deleted === true || h.deleted === 1) continue;
        if (!h.targetServiceRowId) continue;
        const id = optionIdOf(h.targetServiceRowId, h.targetLineNum);
        claimed.set(id, (claimed.get(id) || 0) + (Number(h.noOfItems) || 1));
    }
    return claimed;
}

/** Piece numbers other open holds already name, per line ("row:line" → Set). */
function heldPiecesByOption(holds, excludeId = null) {
    const held = new Map();
    for (const h of holds) {
        if (excludeId != null && Number(h.id) === Number(excludeId)) continue;
        if (h.deleted === true || h.deleted === 1) continue;
        const p = toInt(h.targetPieceNo);
        if (!h.targetServiceRowId || !p) continue;
        const id = optionIdOf(h.targetServiceRowId, h.targetLineNum);
        if (!held.has(id)) held.set(id, new Set());
        held.get(id).add(p);
    }
    return held;
}

/**
 * Check a piece number for a hold on `option`.
 * @returns {number|null} the piece (null when none given)
 */
function checkPieceNo(pieceNo, option, pieces, heldOnLine = null) {
    if (pieceNo == null || pieceNo === "") return null;
    const p = toInt(pieceNo);
    if (!p || p > (Number(option?.items) || 0)) {
        const err = new Error(`That line has ${Number(option?.items) || 0} piece(s): choose a piece from 1 to ${Number(option?.items) || 0}`);
        err.code = "PIECE_NOT_FOUND";
        throw err;
    }
    if ((Number(pieces) || 1) !== 1) {
        const err = new Error("A piece number goes with one piece on hold");
        err.code = "PIECE_ONE_ONLY";
        throw err;
    }
    if (heldOnLine && heldOnLine.has(p)) {
        const err = new Error(`Piece ${p} of that line is already on hold`);
        err.code = "PIECE_TAKEN";
        throw err;
    }
    return p;
}

/**
 * Find the line a hold points to on the invoice as it is now.
 * @returns {{ status: 'ok'|'auto'|'changed'|'missing'|'unset', option: object|null }}
 *   ok      the chosen line (found again by its row + line number or by its signature)
 *   auto    no line chosen, but the item is on the invoice once: that line
 *   changed the chosen line is still there but its add-ons / quantity changed
 *   missing the chosen line is no longer on the invoice
 *   unset   no line chosen and the item is on more than one line
 */
function resolveTarget(hold, options) {
    const list = Array.isArray(options) ? options : [];
    const need = Number(hold.noOfItems) || 1;
    const fits = list.filter((o) => o.items >= need);

    if (!hold.targetServiceRowId) {
        if (fits.length === 1 && list.length === 1) return { status: "auto", option: fits[0] };
        return { status: list.length ? "unset" : "missing", option: null };
    }

    const sig = parseJson(hold.targetSignature, null);
    // shapeIds: the line's add-ons after an earlier hold on it was removed (our own edit).
    const wantShape = sig
        ? Array.isArray(sig.shapeIds)
            ? addOnShape(sig.shapeIds.map((id) => ({ addOnServiceId: id })))
            : addOnShape(sig.addOns)
        : null;
    const same = list.find(
        (o) =>
            o.targetServiceRowId === Number(hold.targetServiceRowId) &&
            (Number(o.targetLineNum) || 0) === (Number(hold.targetLineNum) || 0)
    );
    if (same && same.items >= need && (wantShape == null || addOnShape(same.addOns) === wantShape)) {
        return { status: "ok", option: same };
    }
    if (wantShape != null) {
        // The line moved (lines renumbered after an edit): same add-ons on the same row first.
        // Another line only counts when it is the same size with the same add-on units: a
        // smaller line that happens to carry the same add-on is a different garment.
        const bySig = fits.filter((o) => addOnShape(o.addOns) === wantShape && sameContent(o, sig));
        const onRow = bySig.filter((o) => o.targetServiceRowId === Number(hold.targetServiceRowId));
        if (onRow.length >= 1) return { status: "ok", option: onRow[0] };
        if (bySig.length === 1) return { status: "ok", option: bySig[0] };
    }
    if (same) return { status: "changed", option: same };
    if (list.length === 1 && fits.length === 1) return { status: "auto", option: fits[0] };
    return { status: "missing", option: null };
}

/**
 * Check a chosen line for a hold and return the columns to save.
 * @param {object} choice { targetServiceRowId, targetLineNum?, targetRepairItemId?, removeAddOnIds? }
 * @param {Array<object>} options  lines of that item
 * @param {number} pieces          pieces on hold
 * @param {number} alreadyClaimed  pieces other holds take from that line
 */
function targetColumns(choice, options, pieces, alreadyClaimed = 0, chosenBy = "shop", heldPieces = null) {
    const rowId = toInt(choice?.targetServiceRowId);
    if (!rowId) return null;
    const lineNum = toInt(choice?.targetLineNum);
    const onRow = (options || []).filter((o) => o.targetServiceRowId === rowId);
    // No line number given and the row has one line: that line.
    const option = lineNum == null && onRow.length === 1
        ? onRow[0]
        : onRow.find((o) => (Number(o.targetLineNum) || 0) === (lineNum || 0));
    if (!option) {
        const err = new Error("The chosen line is not on this order's invoice any more");
        err.code = "LINE_NOT_FOUND";
        throw err;
    }
    if (pieces + alreadyClaimed > option.items) {
        const left = Math.max(0, option.items - alreadyClaimed);
        const err = new Error(
            left > 0
                ? `Only ${left} piece(s) of that line can still go on hold`
                : "Every piece of that line is already on hold"
        );
        err.code = "LINE_TOO_FEW";
        throw err;
    }
    let repairItemId = toInt(choice?.targetRepairItemId);
    if (repairItemId && !option.repairItems.some((r) => r.id === repairItemId)) {
        repairItemId = null;
    }
    const addOnIds = parseAddOnIds(choice?.removeAddOnIds).filter((id) =>
        option.addOns.some((a) => a.addOnServiceId === id)
    );
    // Which piece of the line (newer apps); checked against the line and other holds.
    const pieceNo = checkPieceNo(
        choice?.targetPieceNo,
        option,
        pieces,
        heldPieces instanceof Map ? heldPieces.get(option.optionId) : heldPieces
    );
    return {
        targetServiceRowId: option.targetServiceRowId,
        targetLineNum: option.targetLineNum,
        targetSignature: JSON.stringify(option.signature),
        targetRepairItemId: repairItemId,
        targetChosenBy: CHOSEN_BY.includes(chosenBy) ? chosenBy : "shop",
        removeAddOnIds: addOnIds.length ? JSON.stringify(addOnIds) : null,
        targetPieceNo: pieceNo,
    };
}

/**
 * The add-ons of `option` as one hold sees them.
 * Piece known (pieceNo): add-ons on that piece come off with it (coversAllPieces), add-ons
 * on other pieces stay and are left out, so no app asks about them. Add-ons whose pieces
 * are not known follow today's rule: on every piece = comes off, on some = can be ticked.
 */
function addOnsForHold(option, pieceNo) {
    const out = [];
    for (const a of option.addOns || []) {
        const on = pieceNo ? pieceRules.isOnPiece(a, pieceNo) : null;
        if (on === false) continue;
        const all = on === true || a.items >= option.items;
        out.push({
            ...a,
            // On every piece (or on the piece that comes off): it goes by itself.
            coversAllPieces: all,
            // Only on some pieces and we don't know which: ask.
            removable: !all,
        });
    }
    return out;
}

/** What comes off the bill if the customer says "don't clean". */
function amountOffFor(option, pieces, pieceNo, removeIds) {
    if (!option) return null;
    const n = pieceNo ? 1 : pieces;
    let sum = (Number(option.unitPrice) || 0) * n;
    for (const a of addOnsForHold(option, pieceNo)) {
        sum += (Number(a.price) || 0) * addOnUnitsOff(option, a, n, removeIds);
    }
    return pieceRules.round2(sum);
}

/**
 * How many of add-on [a] come off with [n] pieces of [option]. The whole line
 * going takes every unit (a 1-piece line can carry "3x Stain Removal"); else one
 * per piece it covers, or up to its count when the customer ticked it.
 */
function addOnUnitsOff(option, a, n, removeIds = []) {
    const units = Number(a.items) || 0;
    const lineItems = Number(option?.items) || 0;
    if (a.coversAllPieces) {
        if (lineItems > 0 && n >= lineItems) return Math.max(units, n);
        return n;
    }
    if (removeIds.includes(a.addOnServiceId)) return Math.min(n, units);
    return 0;
}

/**
 * The one piece a hold is about, when everyone can see exactly what is on it: the hold
 * is for one piece of a line whose pieces can be told apart (pieceRules.lineAddressable)
 * and the piece is named, or the line has one piece, or all its pieces are the same.
 * Then "don't clean" takes off that piece and only its add-ons; nobody has to choose a
 * line or tick add-ons.
 * @returns {null | {
 *   linePieceNo: number|null,   piece within the line (null: any piece of a same-pieces line)
 *   lineItems: number,
 *   itemPieceNo: number|null,   piece among all pieces of the item ("piece 3 of 4")
 *   itemPieceCount: number|null,
 *   addOns: Array<{ addOnServiceId, name, price, units }>,
 *   amount: number              what comes off the bill
 * }}
 */
function heldPieceOf(hold, option, status, amountOff) {
    if (!option || (status !== "ok" && status !== "auto")) return null;
    if ((Number(hold.noOfItems) || 1) !== 1) return null;
    if (!pieceRules.lineAddressable(option)) return null;
    const items = Number(option.items) || 0;
    const own = toInt(hold.targetPieceNo);
    const no = items === 1 ? 1 : own && own <= items ? own : null;
    // Pieces with different add-ons and none named: the customer still has to say.
    if (!no && pieceRules.linePiecesKnown(items, option.addOns)) return null;
    const list = option.pieces && option.pieces.length ? option.pieces : pieceRules.piecesOfLine(option);
    const piece = list.find((p) => p.pieceNo === (no || 1));
    if (!piece) return null;
    const from = toInt(option.itemPieceFrom);
    return {
        linePieceNo: no,
        lineItems: items,
        itemPieceNo: no && from ? from + no - 1 : null,
        itemPieceCount: toInt(option.itemPieceCount),
        addOns: piece.addOns,
        amount: amountOff ?? piece.amount,
    };
}

/** Piece fields of a hold's `line` (all empty when the piece is not known). */
function pieceFields(hold, option, pieces, removeIds, status = "ok") {
    const pieceNo = pieceRules.effectivePieceNo(hold, option);
    const amountOff = amountOffFor(option, pieces, pieceNo, removeIds);
    const fields = {
        targetPieceNo: toInt(hold.targetPieceNo),
        pieceCount: option ? Number(option.items) || 0 : null,
        pieceKnown: pieceNo != null,
        pieceAddOns: [],
        otherPiecesAddOns: [],
        amountOff,
        heldPiece: heldPieceOf(hold, option, status, amountOff),
    };
    if (pieceNo) {
        const brief = (a, units) => ({
            addOnServiceId: a.addOnServiceId,
            name: a.name,
            price: a.price,
            items: a.items,
            pieces: a.pieces,
            units,
        });
        fields.pieceAddOns = addOnsForHold(option, pieceNo)
            .filter((a) => a.coversAllPieces)
            .map((a) => brief(a, pieceRules.unitsOnPiece(a, pieceNo, option.items) || 1));
        fields.otherPiecesAddOns = (option.addOns || [])
            .filter((a) => pieceRules.isOnPiece(a, pieceNo) === false)
            .map((a) => brief(a, Number(a.items) || 0));
    }
    return fields;
}

/**
 * What the apps / admin show for one hold: its line, the other lines it could be, and
 * which add-ons only cover some pieces (those are the ones that can be ticked off).
 * With a known piece: which add-ons come off with it and which stay (nothing to tick).
 */
function describeHold(hold, options) {
    const pieces = Number(hold.noOfItems) || 1;
    const removeIds = parseAddOnIds(hold.removeAddOnIds);
    const sig = parseJson(hold.targetSignature, null);
    // The line as it was when it was chosen (names kept, so they still show after the
    // piece or add-on is gone).
    const chosen = sig
        ? {
              label: sig.label || null,
              items: Number(sig.items) || null,
              addOns: (sig.addOns || []).map((a) => ({
                  addOnServiceId: Number(a.addOnServiceId),
                  name: a.name || null,
                  items: Number(a.items) || 0,
                  pieces: pieceRules.parsePieces(a.pieces),
              })),
          }
        : null;
    if (hold.deleted === true || hold.deleted === 1) {
        // Dealt with: show what was chosen, never ask again.
        const was = sig
            ? {
                  items: Number(sig.items) || 0,
                  unitPrice: Number(sig.unitPrice) || 0,
                  itemPieceFrom: sig.itemPieceFrom ?? null,
                  itemPieceCount: sig.itemPieceCount ?? null,
                  addOns: (sig.addOns || []).map((a) => ({
                      addOnServiceId: Number(a.addOnServiceId),
                      name: a.name || null,
                      items: Number(a.items) || 0,
                      price: Number(a.price) || 0,
                      pieces: pieceRules.parsePieces(a.pieces),
                  })),
              }
            : null;
        return {
            lineStatus: "done",
            needsLineChoice: false,
            hasChoice: false,
            target: chosen
                ? { targetServiceRowId: Number(hold.targetServiceRowId) || null, targetLineNum: hold.targetLineNum ?? null, items: chosen.items, label: chosen.label, addOns: chosen.addOns, repairItems: [], canHold: false }
                : null,
            chosen,
            targetChosenBy: hold.targetChosenBy || null,
            targetRepairItemId: hold.targetRepairItemId || null,
            removeAddOnIds: removeIds,
            ...pieceFields(hold, was, pieces, removeIds),
            lineOptions: [],
        };
    }
    const { status, option } = resolveTarget(hold, options);
    const pieceNo = pieceRules.effectivePieceNo(hold, option);
    const shape = (o) => ({
        optionId: o.optionId,
        targetServiceRowId: o.targetServiceRowId,
        targetLineNum: o.targetLineNum,
        items: o.items,
        unitPrice: o.unitPrice,
        label: o.label,
        // The hold's own line with a known piece: only that piece's add-ons.
        addOns: addOnsForHold(o, option && o.optionId === option.optionId ? pieceNo : null),
        piecesKnown: Boolean(o.piecesKnown),
        pieceAddressable: Boolean(o.pieceAddressable),
        itemPieceFrom: o.itemPieceFrom ?? null,
        itemPieceCount: o.itemPieceCount ?? null,
        pieces: o.pieces || [],
        repairItems: o.repairItems,
        canHold: o.items >= pieces,
    });
    const fields = pieceFields(hold, option, pieces, removeIds, status);
    return {
        lineStatus: status,
        needsLineChoice: status === "changed" || status === "missing" || status === "unset",
        // The shop pointed at the piece (or its line has one piece / same pieces) and the
        // line still matches: nobody is asked "which one should we send back?", and only
        // that piece's add-ons are shown.
        hasChoice: (options || []).length > 1 && !fields.heldPiece,
        target: option ? shape(option) : null,
        // What was chosen at the time; differs from target when the invoice changed.
        chosen,
        targetChosenBy: hold.targetChosenBy || null,
        targetRepairItemId: hold.targetRepairItemId || null,
        removeAddOnIds: removeIds,
        ...fields,
        lineOptions: (options || []).map(shape),
    };
}

/** Add `line` info to plain on-hold rows (JSON). */
async function attachLineInfo(bookingId, plainRows) {
    const rows = Array.isArray(plainRows) ? plainRows : [];
    if (rows.length === 0) return rows;
    let byKey;
    try {
        byKey = await loadLineOptions(bookingId, {
            keys: rows.map((r) => keyOf(r.serviceId, r.subCategoryId)),
        });
    } catch (err) {
        console.warn("[onHold] line options failed:", err?.message || err);
        return rows;
    }
    for (const r of rows) {
        r.line = describeHold(r, byKey.get(keyOf(r.serviceId, r.subCategoryId)) || []);
    }
    return rows;
}

/**
 * Change the line of a hold that is not dealt with yet (customer before answering, or
 * admin / shop any time before the removal).
 * @returns {Promise<object>} the updated hold row
 */
async function setHoldTarget(hold, choice, chosenBy) {
    const { OnHoldConfirmation } = models();
    if (hold.deleted === true || hold.deleted === 1) {
        const err = new Error("This on-hold item is already dealt with");
        err.code = "HOLD_DONE";
        throw err;
    }
    const key = keyOf(hold.serviceId, hold.subCategoryId);
    const byKey = await loadLineOptions(hold.bookingId, { keys: [key] });
    const options = byKey.get(key) || [];
    const siblings = await OnHoldConfirmation.findAll({
        where: { bookingId: hold.bookingId, serviceId: hold.serviceId, subCategoryId: hold.subCategoryId },
    });
    const claimed = claimedByOption(siblings, hold.id);
    const held = heldPiecesByOption(siblings, hold.id);
    const rowId = toInt(choice?.targetServiceRowId);
    let next;
    let by = chosenBy;
    if (rowId) {
        const onRow = options.filter((o) => o.targetServiceRowId === rowId);
        const lineNum = toInt(choice?.targetLineNum) ?? (onRow.length === 1 ? onRow[0].targetLineNum : null);
        next = { ...choice, targetLineNum: lineNum };
    } else {
        // Only the add-ons (or the piece) change: keep the current line.
        const { option } = resolveTarget(hold, options);
        if (!option) {
            const err = new Error("Choose which line of this item the hold is about");
            err.code = "LINE_REQUIRED";
            throw err;
        }
        next = {
            targetServiceRowId: option.targetServiceRowId,
            targetLineNum: option.targetLineNum,
            targetRepairItemId: choice?.targetRepairItemId ?? hold.targetRepairItemId,
            removeAddOnIds: choice?.removeAddOnIds,
            targetPieceNo: choice?.targetPieceNo,
        };
        by = hold.targetChosenBy || chosenBy;
    }
    const id = optionIdOf(next.targetServiceRowId, next.targetLineNum);
    const piece = pieceForChoice(hold, choice, next.targetServiceRowId, next.targetLineNum);
    const run = (targetPieceNo) =>
        targetColumns({ ...next, targetPieceNo }, options, Number(hold.noOfItems) || 1, claimed.get(id) || 0, by, held);
    let cols;
    if (piece.explicit) {
        cols = run(piece.value);
    } else {
        // The piece the hold already had: kept while it still fits the line, else dropped
        // (never blocks a customer's answer).
        try {
            cols = run(piece.value);
        } catch (err) {
            if (!String(err.code || "").startsWith("PIECE_")) throw err;
            cols = run(null);
        }
    }
    await hold.update(cols);
    return hold;
}

/**
 * The piece to save when a hold's line is (re)chosen: the one sent (a number, or null to
 * clear it), else the hold's own piece while the line stays the same; a different line
 * without a piece has none.
 * @returns {{ explicit: boolean, value: number|null }}
 */
function pieceForChoice(hold, choice, rowId, lineNum) {
    if (choice && choice.targetPieceNo !== undefined) {
        return { explicit: true, value: choice.targetPieceNo === "" ? null : choice.targetPieceNo };
    }
    const same =
        Number(hold.targetServiceRowId) === Number(rowId) &&
        (Number(hold.targetLineNum) || 0) === (Number(lineNum) || 0);
    return { explicit: false, value: same ? toInt(hold.targetPieceNo) : null };
}

/**
 * After pieces were removed from a line for one hold, other open holds on that same
 * line still point at it: record the line's new add-ons so they are not taken for an
 * invoice edit (which would block the shop with "choose which line").
 * When a known piece came off, the pieces above it moved down by one (see
 * utils/addOnPieces.js): the other holds' piece numbers follow.
 * @param {number} bookingId
 * @param {object} option the line the pieces came off (before the removal)
 * @param {number[]} excludeIds holds already dealt with
 * @param {number|null} [removedPieceNo] the piece that came off, when known
 */
async function followOwnRemoval(bookingId, option, excludeIds = [], removedPieceNo = null) {
    const { OnHoldConfirmation } = models();
    const others = await OnHoldConfirmation.findAll({
        where: {
            bookingId,
            deleted: false,
            targetServiceRowId: option.targetServiceRowId,
        },
    });
    const skip = new Set(excludeIds.map(Number));
    const lineNum = Number(option.targetLineNum) || 0;
    const mine = others.filter((h) => !skip.has(Number(h.id)) && (Number(h.targetLineNum) || 0) === lineNum);
    if (!mine.length) return;
    const key = keyOf(mine[0].serviceId, mine[0].subCategoryId);
    const now = ((await loadLineOptions(bookingId, { keys: [key] })).get(key) || []).find(
        (o) => o.targetServiceRowId === Number(option.targetServiceRowId) && (Number(o.targetLineNum) || 0) === lineNum
    );
    for (const h of mine) {
        const changes = {};
        if (removedPieceNo != null && h.targetPieceNo != null) {
            const p = renumberedPiece(h.targetPieceNo, removedPieceNo, now);
            if (p !== toInt(h.targetPieceNo)) changes.targetPieceNo = p;
        }
        const sig = parseJson(h.targetSignature, null);
        if (now && sig) {
            const shapeIds = [...new Set((now.addOns || []).map((a) => Number(a.addOnServiceId)))];
            // The line as it is now, so its pieces match the renumbered piece.
            const cur = signatureOf(now);
            changes.targetSignature = JSON.stringify({
                ...sig,
                items: cur.items,
                addOns: cur.addOns,
                unitPrice: cur.unitPrice,
                shapeIds,
            });
        }
        if (Object.keys(changes).length) await h.update(changes);
    }
}

/** Another hold's piece after `removedPieceNo` came off the line (null when gone / past the end). */
function renumberedPiece(pieceNo, removedPieceNo, lineNow) {
    const p = pieceRules.pieceNoAfterRemoval(pieceNo, removedPieceNo);
    if (p == null) return null;
    if (lineNow && p > (Number(lineNow.items) || 0)) return null;
    return p;
}

module.exports = {
    addOnUnitsOff,
    heldPieceOf,
    finishOption,
    finishOptions,
    followOwnRemoval,
    renumberedPiece,
    heldPiecesByOption,
    checkPieceNo,
    pieceForChoice,
    addOnsForHold,
    amountOffFor,
    keyOf,
    optionIdOf,
    parseAddOnIds,
    loadLineOptions,
    resolveTarget,
    targetColumns,
    claimedByOption,
    describeHold,
    attachLineInfo,
    setHoldTarget,
    addOnShape,
};
