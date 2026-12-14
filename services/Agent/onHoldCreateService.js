'use strict';

/**
 * Put items of an order on hold (shop app, or the office from the admin panel).
 *
 * One record per item (or per piece): { bookingId, serviceId, subCategoryId, noOfItems,
 * description, targetServiceRowId?, targetLineNum?, targetRepairItemId?, targetPieceNo? }.
 * Every item must be on the invoice with enough pieces; the line each hold is about is
 * saved (services/Agent/onHoldLineTargetService.js). The order goes On hold (18) and the
 * customer is told by push, WhatsApp and email.
 *
 * The shop may hold items while the order is being processed (9/10/11). The office may
 * also add more while the order is already On hold or Issue resolving (18/22): the order
 * goes back to On hold, waiting for the customer to answer the new items.
 */

const SHOP_STATUSES = [9, 10, 11];
const ADMIN_STATUSES = [9, 10, 11, 18, 22];
// OnHoldConfirmation.description is a VARCHAR(255).
const DESCRIPTION_MAX = 255;

function errors() {
    const { ValidationError, NotFoundError } = require('../../middlewares/universalErrorHandler');
    return { ValidationError, NotFoundError };
}

/**
 * Check and tidy the records (no database).
 * @returns {{ bookingId: number, cleanRecords: object[], requestedByKey: Map<string, number> }}
 */
function cleanHoldRecords(records, onHoldKey) {
    const { ValidationError } = errors();
    if (!Array.isArray(records) || records.length === 0) {
        throw new ValidationError('Add at least one on-hold item');
    }
    const bookingId = Number(records[0]?.bookingId);
    if (!Number.isInteger(bookingId) || bookingId <= 0) {
        throw new ValidationError('bookingId is required for every on-hold item');
    }
    const requestedByKey = new Map();
    const cleanRecords = records.map((record) => {
        const serviceId = Number(record?.serviceId);
        const subCategoryId = Number(record?.subCategoryId);
        const noOfItems = Number(record?.noOfItems);
        if (Number(record?.bookingId) !== bookingId) {
            throw new ValidationError('All on-hold items must belong to the same order');
        }
        if (!Number.isInteger(serviceId) || serviceId <= 0 ||
            !Number.isInteger(subCategoryId) || subCategoryId <= 0) {
            throw new ValidationError('Select the service and item for every on-hold item');
        }
        if (!Number.isInteger(noOfItems) || noOfItems < 1) {
            throw new ValidationError('Enter how many pieces are on hold for every item');
        }
        const key = onHoldKey(serviceId, subCategoryId);
        requestedByKey.set(key, (requestedByKey.get(key) || 0) + noOfItems);
        const description = typeof record?.description === 'string'
            ? record.description.trim().slice(0, DESCRIPTION_MAX)
            : '';
        return {
            serviceId,
            subCategoryId,
            noOfItems,
            description,
            // Which invoice line (newer shop app / admin); older builds leave these out.
            choice: record?.targetServiceRowId
                ? {
                      targetServiceRowId: record.targetServiceRowId,
                      targetLineNum: record.targetLineNum,
                      targetRepairItemId: record.targetRepairItemId,
                  }
                : null,
            // Which piece of that line (one piece per record).
            targetPieceNo: record?.targetPieceNo ?? null,
        };
    });
    return { bookingId, cleanRecords, requestedByKey };
}

/**
 * @param {object} input
 * @param {object[]} input.records
 * @param {Array<string|null>} input.photos photo path per record (null: none, office only)
 * @param {'shop'|'admin'} input.chosenBy
 */
async function createHolds({ records, photos = [], chosenBy = 'shop' }) {
    const { ValidationError, NotFoundError } = errors();
    const {
        booking,
        bookingHistory,
        customerSelectedService,
        OnHoldConfirmation,
        service,
        subCategories,
        users,
    } = require('../../models');
    const onHoldRemovalService = require('./onHoldRemovalService');
    const onHoldLineTargets = require('./onHoldLineTargetService');
    const { bookingWallClockNow } = require('../../utils/countryTimeZone');
    const { sendNotification } = require('../../utils/notification');
    const { notifyWhatsApp } = require('../whatsappService');
    const { enqueueEmail } = require('../email/emailOutbox');
    const { onHoldPushBody, parseOnHoldDescription } = require('../../utils/onHoldSummary');

    const byAdmin = chosenBy === 'admin';
    const { bookingId, cleanRecords, requestedByKey } = cleanHoldRecords(records, onHoldRemovalService.onHoldKey);
    if (!byAdmin && photos.length !== cleanRecords.length) {
        throw new ValidationError('Each on-hold item needs one photo');
    }

    const bookingRow = await booking.findByPk(bookingId, {
        attributes: ['id', 'bookingStatusId', 'customerId', 'driverId', 'orderTrackId'],
    });
    if (!bookingRow) {
        throw new NotFoundError('Booking not found');
    }
    const allowed = byAdmin ? ADMIN_STATUSES : SHOP_STATUSES;
    if (!allowed.includes(Number(bookingRow.bookingStatusId))) {
        throw new ValidationError(
            byAdmin
                ? 'Items can only be put on hold while the order is at the shop (processing or on hold)'
                : 'Items can only be put on hold while the order is being processed at the shop'
        );
    }

    // Every flagged item must be on the invoice, with enough pieces.
    const activeLines = await customerSelectedService.findAll({
        where: { bookingId, status: true },
        attributes: ['serviceId', 'subCategoryId', 'items'],
    });
    const piecesByKey = new Map();
    for (const line of activeLines) {
        const key = onHoldRemovalService.onHoldKey(line.serviceId, line.subCategoryId);
        piecesByKey.set(key, (piecesByKey.get(key) || 0) + (Number(line.items) || 0));
    }
    for (const [key, requested] of requestedByKey) {
        const available = piecesByKey.get(key) || 0;
        if (available === 0) {
            throw new ValidationError("An on-hold item is not on this order's invoice");
        }
        if (requested > available) {
            throw new ValidationError(
                `Only ${available} piece(s) of this item are on the invoice`
            );
        }
    }

    // The line each hold is about. A chosen line is checked against the pieces other
    // holds (this round and earlier, not yet dealt with) already take from it. An item
    // that is on the invoice once gets that line; an older app's hold on an item with
    // several lines is left open for the customer / admin to choose.
    const lineOptions = await onHoldLineTargets.loadLineOptions(bookingId, {
        keys: [...requestedByKey.keys()],
    });
    const earlierHolds = await OnHoldConfirmation.findAll({
        where: { bookingId, deleted: false },
    });
    const claimed = onHoldLineTargets.claimedByOption(earlierHolds);
    // Pieces other holds already name: the same piece can't go on hold twice.
    const heldPieces = onHoldLineTargets.heldPiecesByOption(earlierHolds);
    const targetsByIndex = cleanRecords.map((rec) => {
        const key = onHoldRemovalService.onHoldKey(rec.serviceId, rec.subCategoryId);
        const options = lineOptions.get(key) || [];
        let choice = rec.choice;
        let by = chosenBy;
        if (!choice && options.length === 1) {
            choice = { targetServiceRowId: options[0].targetServiceRowId, targetLineNum: options[0].targetLineNum };
            by = 'auto';
        }
        if (!choice) return {};
        const onRow = options.filter((o) => o.targetServiceRowId === Number(choice.targetServiceRowId));
        const lineNum = Number(choice.targetLineNum) > 0
            ? Number(choice.targetLineNum)
            : onRow.length === 1 ? onRow[0].targetLineNum : null;
        const optionId = onHoldLineTargets.optionIdOf(choice.targetServiceRowId, lineNum);
        let cols;
        try {
            cols = onHoldLineTargets.targetColumns(
                { ...choice, targetPieceNo: rec.targetPieceNo },
                options,
                rec.noOfItems,
                claimed.get(optionId) || 0,
                by,
                heldPieces
            );
        } catch (err) {
            throw new ValidationError(err.message);
        }
        claimed.set(optionId, (claimed.get(optionId) || 0) + rec.noOfItems);
        if (cols?.targetPieceNo) {
            if (!heldPieces.has(optionId)) heldPieces.set(optionId, new Set());
            heldPieces.get(optionId).add(cols.targetPieceNo);
        }
        return cols || {};
    });

    const { date: currentDate, time: currentTime } = await bookingWallClockNow(bookingId);

    const responseData = [];
    for (let i = 0; i < cleanRecords.length; i++) {
        const { choice, targetPieceNo, ...recordColumns } = cleanRecords[i];
        const createConformation = await OnHoldConfirmation.create({
            ...recordColumns,
            ...targetsByIndex[i],
            bookingId,
            onHoldImg: photos[i] || null,
        });
        responseData.push({
            message: 'Hold Confirmation Submitted',
            record: createConformation,
        });
    }

    if (Number(bookingRow.bookingStatusId) !== 18) {
        await booking.update(
            { bookingStatusId: 18 },
            { where: { id: bookingId } }
        );
        await bookingHistory.create({
            date: currentDate,
            time: currentTime,
            bookingId,
            bookingStatusId: 18,
        });
    }

    // Tell the customer there is something to answer, naming the item and the
    // issue (the app opens the on-hold review sheet from `type`).
    const createdIds = responseData.map((r) => r.record.id);
    let heldRows = [];
    try {
        heldRows = await OnHoldConfirmation.findAll({
            where: { id: createdIds },
            include: [
                { model: service, attributes: ['id', 'name'], paranoid: false },
                { model: subCategories, attributes: ['id', 'name'], paranoid: false },
            ],
            order: [['id', 'ASC']],
        });
    } catch (err) {
        console.warn('[onHold] could not load item names for the message:', err?.message || err);
    }
    sendNotification(
        bookingRow.customerId,
        'Items on hold: your answer needed',
        onHoldPushBody(heldRows, bookingRow.orderTrackId),
        { bookingId: bookingId, driverId: bookingRow.driverId, type: 'ORDER_ON_HOLD' }
    );
    // One WhatsApp per round of holds (a later round on the same order is new).
    notifyWhatsApp('on_hold', bookingId, {
        dedupeKey: `hold-${createdIds[0] || Date.now()}`,
        extra: { itemCount: createdIds.length },
    });

    // Same detail by email, so a customer without app notifications still knows.
    try {
        const customerData = await users.findOne({
            where: { id: bookingRow.customerId },
            attributes: ['firstName', 'email'],
        });
        await enqueueEmail('onHold', {
            email: customerData?.email,
            userName: customerData?.firstName || 'Customer',
            orderNumber: bookingRow.orderTrackId || String(bookingId),
            items: heldRows.map((row) => {
                const r = row.get ? row.get({ plain: true }) : row;
                const { risk, shopNote } = parseOnHoldDescription(r.description);
                return {
                    serviceName: r.service?.name || null,
                    itemName: r.subCategory?.name || null,
                    pieces: Number(r.noOfItems) || 0,
                    risk,
                    shopNote,
                    photo: r.onHoldImg || null,
                };
            }),
        });
    } catch (emailError) {
        console.error('⚠️ Failed to queue on-hold email:', emailError.message);
    }

    if (byAdmin) {
        console.log(`[onHold] ${createdIds.length} hold(s) added by the office on booking ${bookingId}`);
    }
    return { bookingId, responseData, createdIds };
}

module.exports = { createHolds, cleanHoldRecords, SHOP_STATUSES, ADMIN_STATUSES };
