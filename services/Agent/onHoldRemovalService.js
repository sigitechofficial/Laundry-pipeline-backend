/**
 * Applies the customer's on-hold decisions to the invoice.
 *
 * OnHoldConfirmation fields:
 *   responseConformation  the customer has answered this row
 *   customerResponse      true = keep / clean as normal, false = remove from the order
 *                         (same meaning in the customer app and the website)
 *   deleted               the shop has dealt with the answer: the removal is applied,
 *                         or a "keep" row was acknowledged by an older agent app build
 *   noOfItems             pieces of that service line the shop put on hold
 */
const { Op } = require("sequelize");
const {
    OnHoldConfirmation,
    customerSelectedService,
    customerSelectedServiceLine,
    customerSelectedServiceAddOn,
    customerSelectedRepairItem,
} = require("../../models");
const invoiceManagementService = require("./invoiceManagementService");
const { addOnAfterPieceRemoval } = require("../../utils/addOnPieces");

function isTrue(value) {
    return value === true || value === 1 || value === "1";
}

function onHoldKey(serviceId, subCategoryId) {
    return `${Number(serviceId)}:${Number(subCategoryId)}`;
}

function onHoldPieces(row) {
    const qty = Number(row?.noOfItems);
    return Number.isInteger(qty) && qty > 0 ? qty : 1;
}

function isPendingRemoval(row) {
    return (
        isTrue(row.responseConformation) &&
        !isTrue(row.customerResponse) &&
        !isTrue(row.deleted)
    );
}

function isAwaitingCustomer(row) {
    return !isTrue(row.deleted) && !isTrue(row.responseConformation);
}

/**
 * Take `removeQty` pieces off one invoice line. The whole line goes when every
 * piece is removed, or when it is a repair line (its price comes from the
 * garments, not the quantity). Otherwise pieces come off the last split lines
 * first so that sum(split lines) still equals the service quantity.
 * @returns {Promise<number>} pieces actually removed
 */
async function removePiecesFromLine(line, removeQty) {
    const current = Number(line.items) || 0;
    const repairCount = customerSelectedRepairItem
        ? await customerSelectedRepairItem.count({
              where: { customerSelectedServiceId: line.id },
          })
        : 0;

    // A repair row is priced per piece like any other line (its garments are only the
    // customer's notes), so it loses pieces like one. Only the un-priced placeholder for
    // a whole alteration booking (no item) goes as a whole.
    if (removeQty >= current || (repairCount > 0 && line.subCategoryId == null)) {
        await line.update({ status: false });
        return current;
    }

    const newItems = current - removeQty;
    const splitLines = await customerSelectedServiceLine.findAll({
        where: { customerSelectedServiceId: line.id },
        order: [
            ["lineNum", "DESC"],
            ["id", "DESC"],
        ],
    });

    let remaining = removeQty;
    for (const split of splitLines) {
        if (remaining <= 0) break;
        const splitItems = Number(split.items) || 0;
        const take = Math.min(splitItems, remaining);
        remaining -= take;
        const left = splitItems - take;
        if (left <= 0) {
            await customerSelectedServiceAddOn.destroy({
                where: { customerSelectedServiceLineId: split.id },
            });
            await split.destroy();
        } else {
            await split.update({ items: left });
            // An add-on can't cover more pieces than its line still has.
            await customerSelectedServiceAddOn.update(
                { items: left },
                {
                    where: {
                        customerSelectedServiceLineId: split.id,
                        items: { [Op.gt]: left },
                    },
                }
            );
        }
    }

    // Legacy flat add-ons (no split line) are capped to the new quantity.
    await customerSelectedServiceAddOn.update(
        { items: newItems },
        {
            where: {
                customerSelectedServiceId: line.id,
                customerSelectedServiceLineId: null,
                items: { [Op.gt]: newItems },
            },
        }
    );

    await line.update({ items: newItems });
    return removeQty;
}

/**
 * Take pieces off the one line a hold points to.
 * Known piece (pieceNo): the add-ons on that piece come off with it, the others stay, and
 * the pieces above it move down by one (utils/addOnPieces.js).
 * Otherwise: add-ons on every piece shrink with the line; an add-on on only some pieces
 * stays unless the customer / admin ticked it (removeAddOnIds), then it loses the same pieces.
 * @returns {Promise<number>} pieces removed
 */
async function removePiecesFromTarget(option, removeQty, { removeAddOnIds = [], repairItemId = null, pieceNo = null } = {}) {
    const row = await customerSelectedService.findByPk(option.targetServiceRowId);
    if (!row || row.status === false) return 0;
    const rowItems = Number(row.items) || 0;
    const qty = Math.min(removeQty, rowItems, Number(option.items) || 0);
    if (qty <= 0) return 0;
    const ticked = new Set((removeAddOnIds || []).map(Number));

    const known = qty === 1 ? pieceNo : null;
    const shrinkAddOns = async (addOnRows, newLineItems) => {
        for (const a of addOnRows) {
            const items = Number(a.items) || 0;
            const next = addOnAfterPieceRemoval(a, {
                qty,
                pieceNo: known,
                ticked: ticked.has(Number(a.addOnServiceId)),
                newLineItems,
            });
            if (next.destroy) await a.destroy();
            else if (next.items !== items || JSON.stringify(next.pieces) !== JSON.stringify(a.pieces ?? null)) {
                await a.update({ items: next.items, pieces: next.pieces });
            }
        }
    };

    if (option.targetLineNum != null) {
        const split = await customerSelectedServiceLine.findOne({
            where: { customerSelectedServiceId: row.id, lineNum: option.targetLineNum },
            order: [["id", "ASC"]],
        });
        if (split) {
            const newSplit = Math.max(0, (Number(split.items) || 0) - qty);
            const lineAddOns = await customerSelectedServiceAddOn.findAll({
                where: { customerSelectedServiceLineId: split.id },
            });
            await shrinkAddOns(lineAddOns, newSplit);
            if (newSplit <= 0) await split.destroy();
            else await split.update({ items: newSplit });
        }
    }
    // Flat add-ons (no split line) belong to the whole row.
    const flat = await customerSelectedServiceAddOn.findAll({
        where: { customerSelectedServiceId: row.id, customerSelectedServiceLineId: null },
    });
    await shrinkAddOns(flat, rowItems - qty);

    if (repairItemId && customerSelectedRepairItem) {
        const garment = await customerSelectedRepairItem.findOne({
            where: { id: repairItemId, customerSelectedServiceId: row.id },
        });
        if (garment) {
            const { customerSelectedRepairItemOption, customerSelectedRepairItemImage } = require("../../models");
            if (customerSelectedRepairItemOption) {
                await customerSelectedRepairItemOption.destroy({ where: { customerSelectedRepairItemId: garment.id } });
            }
            if (customerSelectedRepairItemImage) {
                await customerSelectedRepairItemImage.destroy({ where: { customerSelectedRepairItemId: garment.id } });
            }
            await garment.destroy();
        }
    }

    if (qty >= rowItems) await row.update({ status: false });
    else await row.update({ items: rowItems - qty });
    return qty;
}

/**
 * Remove the pieces the customer asked to remove, mark those rows handled and
 * recalculate the invoice totals.
 * @param {number} bookingId
 * @param {{ keys?: string[] }} [options] limit to these "serviceId:subCategoryId" keys
 * @returns {Promise<{ changed: boolean, removedPieces: number }>}
 */
async function applyCustomerRemovals(bookingId, { keys = null } = {}) {
    const lineTargets = require("./onHoldLineTargetService");
    const pieceRules = require("../../utils/addOnPieces");
    const wanted = Array.isArray(keys) ? new Set(keys) : null;
    const rows = await OnHoldConfirmation.findAll({ where: { bookingId }, order: [["id", "ASC"]] });

    const groups = new Map();
    for (const row of rows) {
        if (!isPendingRemoval(row)) continue;
        const key = onHoldKey(row.serviceId, row.subCategoryId);
        if (wanted && !wanted.has(key)) continue;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(row);
    }

    let removedPieces = 0;
    const needsChoice = [];
    const removedHoldIds = [];
    // What each piece took off the bill, for the refund email / Stripe metadata.
    const removedLines = [];
    // Saved on each hold for the admin payment breakdown (utils/onHoldRemovalRecord.js).
    const recordRules = require("../../utils/onHoldRemovalRecord");
    const records = new Map();
    for (const [key, group] of groups) {
        // Holds that name their line first, each against the invoice as it is now.
        const legacy = [];
        const done = [];
        // Piece numbers as the customer saw them, before this round moves them down.
        const plain = (h) => (h.get ? h.get({ plain: true }) : h);
        const firstOptions = (await lineTargets.loadLineOptions(bookingId, { keys: [key] })).get(key) || [];
        const firstLook = new Map(group.map((h) => [h.id, lineTargets.describeHold(plain(h), firstOptions)]));
        for (const hold of group) {
            // An earlier piece of this round may have updated this hold's saved line.
            await hold.reload();
            const options = (await lineTargets.loadLineOptions(bookingId, { keys: [key] })).get(key) || [];
            const { status, option } = lineTargets.resolveTarget(hold, options);
            if (status === "ok" || status === "auto") {
                // The piece, when the shop said which one and the add-ons say which pieces.
                const pieceNo = pieceRules.effectivePieceNo(hold, option);
                const off = lineTargets.describeHold(plain(hold), options);
                const removeIds = lineTargets.parseAddOnIds(hold.removeAddOnIds);
                const removed = await removePiecesFromTarget(option, onHoldPieces(hold), {
                    removeAddOnIds: removeIds,
                    repairItemId: hold.targetRepairItemId,
                    pieceNo,
                });
                removedPieces += removed;
                done.push(hold.id);
                if (removed > 0) {
                    records.set(hold.id, recordRules.buildRemovalRecord(option, removed, pieceNo, removeIds, lineTargets));
                }
                if (removed > 0 && off?.amountOff != null) {
                    const name = option.itemName || "Item";
                    const seen = firstLook.get(hold.id) || off;
                    const piece = seen.pieceKnown && seen.targetPieceNo && seen.pieceCount > 1
                        ? ` – piece ${seen.targetPieceNo} of ${seen.pieceCount}`
                        : removed > 1 ? ` ×${removed}` : "";
                    removedLines.push({ holdId: hold.id, label: `${name}${piece}`, amount: Number(off.amountOff) || 0 });
                }
                if (removed > 0) {
                    // Other holds on the line: new add-ons, and piece numbers moved down
                    // (also when the add-ons don't say which pieces).
                    const own = Number(hold.targetPieceNo) || null;
                    const shifted = pieceNo ??
                        (onHoldPieces(hold) === 1 && own && own <= (Number(option.items) || 0) ? own : null);
                    await lineTargets.followOwnRemoval(bookingId, option, done, shifted);
                }
            } else if (status === "unset") {
                legacy.push(hold);
            } else if (options.length === 0) {
                // The shop already took the item off the invoice: nothing left to remove.
                done.push(hold.id);
            } else {
                // The chosen line changed or is gone: never guess, ask the shop / admin.
                needsChoice.push({ id: hold.id, key, lineStatus: status });
            }
        }

        if (legacy.length) {
            // Holds from older apps (no line saved): newest lines first, but lines with
            // repair garments last, so a plain piece goes before a repaired one.
            let remaining = legacy.reduce((sum, row) => sum + onHoldPieces(row), 0);
            const lines = await customerSelectedService.findAll({
                where: {
                    bookingId,
                    serviceId: legacy[0].serviceId,
                    subCategoryId: legacy[0].subCategoryId,
                    status: true,
                },
                order: [["id", "DESC"]],
            });
            const withRepairs = new Set();
            if (customerSelectedRepairItem && lines.length > 1) {
                const garments = await customerSelectedRepairItem.findAll({
                    where: { customerSelectedServiceId: lines.map((l) => l.id) },
                    attributes: ["customerSelectedServiceId"],
                });
                garments.forEach((g) => withRepairs.add(Number(g.customerSelectedServiceId)));
            }
            lines.sort((a, b) => (withRepairs.has(a.id) ? 1 : 0) - (withRepairs.has(b.id) ? 1 : 0));
            // Pieces taken, at their line's price, in order (shared out to the holds below).
            const taken = [];
            for (const line of lines) {
                if (remaining <= 0) break;
                const removed = await removePiecesFromLine(
                    line,
                    Math.min(remaining, Number(line.items) || 0)
                );
                remaining -= removed;
                removedPieces += removed;
                for (let k = 0; k < removed; k++) taken.push(Number(line.categoryPrice) || 0);
            }
            let at = 0;
            for (const row of legacy) {
                const prices = taken.slice(at, at + onHoldPieces(row));
                at += prices.length;
                if (!prices.length) continue;
                const rec = recordRules.legacyRemovalRecord({
                    itemName: null,
                    unitPrice: prices[0],
                    pieces: prices.length,
                });
                rec.itemAmount = recordRules.round2(prices.reduce((x, y) => x + y, 0));
                rec.amount = rec.itemAmount;
                records.set(row.id, rec);
            }
            done.push(...legacy.map((row) => row.id));
        }

        if (done.length) {
            await OnHoldConfirmation.update({ deleted: true }, { where: { id: done } });
            for (const id of done) {
                if (!records.has(id)) continue;
                try {
                    await OnHoldConfirmation.update(recordRules.removalColumns(records.get(id)), { where: { id } });
                } catch (err) {
                    // Only the breakdown is lost; the removal itself stands.
                    console.warn(`[onHold] removal record not saved for hold ${id}:`, err?.message || err);
                }
            }
            removedHoldIds.push(...done);
        }
    }

    let refund = null;
    if (removedPieces > 0) {
        // Offer and credit as if the returned items had never been on the bill: credit it
        // no longer needs goes back to the customer's credit, the card gets back the rest.
        const { totals } = await invoiceManagementService.finalizeInvoiceDraftTotals({
            bookingId,
            preserveInvoiceStatus: true,
            settlePaidDiscounts: true,
        });
        // Card money already taken above the new amount goes back to the card.
        refund = await require("./onHoldRemovalRefundService").refundOverpaymentAfterRemoval(bookingId, {
            holdIds: removedHoldIds,
            lines: removedLines,
            summary: totals?.paymentSummary || null,
        });
        try {
            // Garment count on the order / delivery proof follows the removal.
            await invoiceManagementService.updateBookingTotalItems(bookingId);
        } catch (err) {
            console.warn("[onHold] total items not updated:", err?.message || err);
        }
    }

    return { changed: removedPieces > 0, removedPieces, needsChoice, refund };
}

/**
 * Older agent app builds read customerResponse = true as "remove" and send
 * those rows to agentUpdateInvoice. Nothing is removed for a "keep" answer;
 * the row is only marked handled so the old build can move on.
 */
async function acknowledgeKeptRows(bookingId, keys) {
    const wanted = new Set(keys);
    const rows = await OnHoldConfirmation.findAll({ where: { bookingId } });
    const ids = rows
        .filter(
            (row) =>
                isTrue(row.responseConformation) &&
                isTrue(row.customerResponse) &&
                !isTrue(row.deleted) &&
                wanted.has(onHoldKey(row.serviceId, row.subCategoryId))
        )
        .map((row) => row.id);
    if (ids.length > 0) {
        await OnHoldConfirmation.update({ deleted: true }, { where: { id: ids } });
    }
    return ids.length;
}

module.exports = {
    isTrue,
    onHoldKey,
    isPendingRemoval,
    isAwaitingCustomer,
    applyCustomerRemovals,
    removePiecesFromTarget,
    acknowledgeKeptRows,
};
