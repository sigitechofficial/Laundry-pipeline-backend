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
const {
    customerSelectedService,
    customerSelectedServiceLine,
    customerSelectedServiceAddOn,
    customerSelectedRepairItem,
    customerSelectedRepairItemOption,
    customerSelectedRepairItemImage,
    addOnServices,
    subCategories,
} = require("../../models");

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
        })),
        repairItemIds: (option.repairItems || []).map((r) => r.id),
    };
}

/**
 * Every line of the booking's active invoice that a hold can point to, per item key.
 * @param {number} bookingId
 * @param {{ keys?: string[] }} [opts]
 * @returns {Promise<Map<string, Array<object>>>} "serviceId:subCategoryId" → options
 */
async function loadLineOptions(bookingId, { keys = null } = {}) {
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

    for (const list of byKey.values()) {
        for (const o of list) {
            o.optionId = optionIdOf(o.targetServiceRowId, o.targetLineNum);
            o.label = optionLabel(o);
            o.signature = signatureOf(o);
        }
    }
    return byKey;
}

function optionLabel(o) {
    const parts = [`${o.itemName || "Item"} ×${o.items}`];
    const extras = o.addOns.map((a) =>
        a.items && a.items < o.items ? `${a.name || "Add-on"} ×${a.items}` : a.name || "Add-on"
    );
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
        const bySig = fits.filter((o) => addOnShape(o.addOns) === wantShape);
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
function targetColumns(choice, options, pieces, alreadyClaimed = 0, chosenBy = "shop") {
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
    return {
        targetServiceRowId: option.targetServiceRowId,
        targetLineNum: option.targetLineNum,
        targetSignature: JSON.stringify(option.signature),
        targetRepairItemId: repairItemId,
        targetChosenBy: CHOSEN_BY.includes(chosenBy) ? chosenBy : "shop",
        removeAddOnIds: addOnIds.length ? JSON.stringify(addOnIds) : null,
    };
}

/**
 * What the apps / admin show for one hold: its line, the other lines it could be, and
 * which add-ons only cover some pieces (those are the ones that can be ticked off).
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
              })),
          }
        : null;
    if (hold.deleted === true || hold.deleted === 1) {
        // Dealt with: show what was chosen, never ask again.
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
            lineOptions: [],
        };
    }
    const { status, option } = resolveTarget(hold, options);
    const shape = (o) => ({
        optionId: o.optionId,
        targetServiceRowId: o.targetServiceRowId,
        targetLineNum: o.targetLineNum,
        items: o.items,
        unitPrice: o.unitPrice,
        label: o.label,
        addOns: o.addOns.map((a) => ({
            ...a,
            // On every piece: it shrinks with the line by itself, no need to ask.
            coversAllPieces: a.items >= o.items,
            // Only on some pieces: we can't know if it was on the returned one, so ask.
            removable: a.items < o.items,
        })),
        repairItems: o.repairItems,
        canHold: o.items >= pieces,
    });
    return {
        lineStatus: status,
        needsLineChoice: status === "changed" || status === "missing" || status === "unset",
        hasChoice: (options || []).length > 1,
        target: option ? shape(option) : null,
        // What was chosen at the time; differs from target when the invoice changed.
        chosen,
        targetChosenBy: hold.targetChosenBy || null,
        targetRepairItemId: hold.targetRepairItemId || null,
        removeAddOnIds: removeIds,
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
    const { OnHoldConfirmation } = require("../../models");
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
    const rowId = toInt(choice?.targetServiceRowId);
    let cols;
    if (rowId) {
        const onRow = options.filter((o) => o.targetServiceRowId === rowId);
        const lineNum = toInt(choice?.targetLineNum) ?? (onRow.length === 1 ? onRow[0].targetLineNum : null);
        const id = optionIdOf(rowId, lineNum);
        cols = targetColumns(choice, options, Number(hold.noOfItems) || 1, claimed.get(id) || 0, chosenBy);
    } else {
        // Only the add-ons change: keep the current line.
        const { option } = resolveTarget(hold, options);
        if (!option) {
            const err = new Error("Choose which line of this item the hold is about");
            err.code = "LINE_REQUIRED";
            throw err;
        }
        cols = targetColumns(
            {
                targetServiceRowId: option.targetServiceRowId,
                targetLineNum: option.targetLineNum,
                targetRepairItemId: choice?.targetRepairItemId ?? hold.targetRepairItemId,
                removeAddOnIds: choice?.removeAddOnIds,
            },
            options,
            Number(hold.noOfItems) || 1,
            claimed.get(option.optionId) || 0,
            hold.targetChosenBy || chosenBy
        );
    }
    await hold.update(cols);
    return hold;
}

/**
 * After pieces were removed from a line for one hold, other open holds on that same
 * line still point at it: record the line's new add-ons so they are not taken for an
 * invoice edit (which would block the shop with "choose which line").
 * @param {number} bookingId
 * @param {object} option the line the pieces came off (before the removal)
 * @param {number[]} excludeIds holds already dealt with
 */
async function followOwnRemoval(bookingId, option, excludeIds = []) {
    const { OnHoldConfirmation } = require("../../models");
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
    if (!now) return;
    const shapeIds = [...new Set((now.addOns || []).map((a) => Number(a.addOnServiceId)))];
    for (const h of mine) {
        const sig = parseJson(h.targetSignature, null);
        if (!sig) continue;
        await h.update({ targetSignature: JSON.stringify({ ...sig, shapeIds }) });
    }
}

module.exports = {
    followOwnRemoval,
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
