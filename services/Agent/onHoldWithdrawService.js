'use strict';

/**
 * The shop takes back an on-hold item it put on hold by mistake.
 *
 * Allowed only while the customer has not answered that item (and the round is
 * still open). The row is deleted outright: a hold made by mistake should not
 * show anywhere (customer app, admin, reports, line choice).
 *
 * After it is gone the order goes where it would be without it:
 *   - other items of this round still wait for the customer → stays On hold (18)
 *   - the others are all answered → Issue resolving (22), as if the customer had
 *     just answered the last one
 *   - nothing left on hold → back to the status it had before the hold (9/10/11,
 *     11 when unknown)
 * The customer gets a push saying the item is no longer on hold.
 */

const ON_HOLD = 18;
const ANSWERED = 22;
const BEFORE_HOLD = [9, 10, 11];

const isTrue = (v) => v === true || v === 1 || v === '1';

// Loads only what the caller did not pass in, so tests with in-memory models
// never open the real database config.
function defaultDeps(given = {}) {
    const deps = {};
    if (!given.models) deps.models = require('../../models');
    if (!given.sendNotification) {
        deps.sendNotification = require('../../utils/notification').sendNotification;
    }
    if (!given.bookingWallClockNow) {
        deps.bookingWallClockNow = require('../../utils/countryTimeZone').bookingWallClockNow;
    }
    if (!given.log) deps.log = (...args) => console.log(...args);
    return deps;
}

/** "Silk Dress", "Dry Clean · Silk Dress", or "the item". */
function itemName(row) {
    const r = row && typeof row.get === 'function' ? row.get({ plain: true }) : row || {};
    return r.subCategory?.name || r.service?.name || 'the item';
}

/**
 * Where the order goes once the hold is gone.
 * @param {object[]} remaining holds of this round still open (not resolved, not done)
 * @param {number|null} statusBefore last of 9/10/11 before the hold, if known
 */
function nextStatus(remaining, statusBefore) {
    if (remaining.length === 0) {
        return BEFORE_HOLD.includes(Number(statusBefore)) ? Number(statusBefore) : 11;
    }
    const waiting = remaining.filter((h) => !isTrue(h.responseConformation));
    return waiting.length > 0 ? ON_HOLD : ANSWERED;
}

/** Push text for the customer. */
function customerMessage({ name, orderNo, waitingLeft, byAdmin = false }) {
    const who = byAdmin ? 'We' : 'The shop';
    const title = `Order #${orderNo}: ${name} is no longer on hold`;
    const body = waitingLeft > 0
        ? `${who} took ${name} off hold. It will be cleaned as normal. ` +
          `You still have ${waitingLeft} item${waitingLeft === 1 ? '' : 's'} to answer.`
        : `${who} took ${name} off hold. It will be cleaned as normal, nothing for you to do.`;
    return { title, body };
}

function createOnHoldWithdrawService(overrides = {}) {
    const deps = { ...defaultDeps(overrides), ...overrides };

    /**
     * The office (byAdmin) may also take off a hold the customer has already answered,
     * as long as the shop has not dealt with it yet (order On hold or Issue resolving).
     * @param {{ bookingId: number, onHoldId: number, actorUserId?: number, byAdmin?: boolean }} input
     * @returns {Promise<{ bookingStatusId: number, remaining: number, waiting: number }>}
     */
    async function withdraw({ bookingId, onHoldId, actorUserId = null, byAdmin = false }) {
        const { models } = deps;
        const { OnHoldConfirmation, booking, bookingHistory, sequelize } = models;
        const bId = Number(bookingId);
        const hId = Number(onHoldId);
        if (!Number.isInteger(bId) || bId <= 0 || !Number.isInteger(hId) || hId <= 0) {
            throw deps.validationError('bookingId and onHoldId are required');
        }

        const result = await sequelize.transaction(async (t) => {
            const order = await booking.findByPk(bId, {
                attributes: ['id', 'bookingStatusId', 'customerId', 'driverId', 'orderTrackId'],
                transaction: t,
                lock: t.LOCK.UPDATE,
            });
            if (!order) throw deps.notFoundError('Order not found');

            const hold = await OnHoldConfirmation.findOne({
                where: { id: hId, bookingId: bId },
                include: [
                    { model: models.service, attributes: ['id', 'name'], paranoid: false },
                    { model: models.subCategories, attributes: ['id', 'name'], paranoid: false },
                ],
                transaction: t,
                lock: { level: t.LOCK.UPDATE, of: OnHoldConfirmation },
            });
            if (!hold) throw deps.notFoundError('This on-hold item was not found on the order');
            const current = Number(order.bookingStatusId);
            const allowed = byAdmin ? [ON_HOLD, ANSWERED] : [ON_HOLD];
            if (!allowed.includes(current)) {
                throw deps.validationError(
                    byAdmin
                        ? 'This hold can no longer be removed: the order is not on hold any more'
                        : 'This hold can no longer be removed: the order is not waiting for the customer'
                );
            }
            if (!byAdmin && isTrue(hold.responseConformation)) {
                throw deps.validationError(
                    'The customer has already answered this item, so it can\'t be removed. Ask the office if it needs changing.'
                );
            }
            if (isTrue(hold.deleted) || hold.resolvedAt) {
                throw deps.validationError('This hold is already finished and can\'t be removed');
            }

            const name = itemName(hold);
            await hold.destroy({ transaction: t });

            const remaining = await OnHoldConfirmation.findAll({
                where: { bookingId: bId, deleted: false, resolvedAt: null },
                attributes: ['id', 'responseConformation'],
                transaction: t,
            });
            const waiting = remaining.filter((h) => !isTrue(h.responseConformation)).length;

            let statusBefore = null;
            if (remaining.length === 0) {
                const last = await bookingHistory.findOne({
                    where: { bookingId: bId, bookingStatusId: BEFORE_HOLD },
                    order: [['id', 'DESC']],
                    attributes: ['bookingStatusId'],
                    transaction: t,
                });
                statusBefore = last ? Number(last.bookingStatusId) : null;
            }
            const status = nextStatus(remaining, statusBefore);
            if (status !== current) {
                await booking.update({ bookingStatusId: status }, { where: { id: bId }, transaction: t });
                const { date, time } = await deps.bookingWallClockNow(bId);
                await bookingHistory.create(
                    { date, time, bookingId: bId, bookingStatusId: status },
                    { transaction: t }
                );
            }
            return { order, name, status, remaining: remaining.length, waiting };
        });

        deps.log(
            `[onHold] hold ${hId} on booking ${bId} withdrawn by ${byAdmin ? 'admin' : 'user'} ${actorUserId ?? '?'}; ` +
            `status now ${result.status}, ${result.remaining} hold(s) left`
        );

        try {
            const { title, body } = customerMessage({
                name: result.name,
                orderNo: result.order.orderTrackId || bId,
                waitingLeft: result.waiting,
                byAdmin,
            });
            const data = { bookingId: bId, driverId: result.order.driverId };
            // Items still to answer: the app opens the on-hold sheet again.
            if (result.waiting > 0) data.type = 'ORDER_ON_HOLD';
            await deps.sendNotification(result.order.customerId, title, body, data);
        } catch (err) {
            console.warn('[onHold] withdraw push failed:', err?.message || err);
        }

        return {
            bookingStatusId: result.status,
            remaining: result.remaining,
            waiting: result.waiting,
        };
    }

    return { withdraw };
}

function errorsFromHandler() {
    const { ValidationError, NotFoundError } = require('../../middlewares/universalErrorHandler');
    return {
        validationError: (msg) => new ValidationError(msg),
        notFoundError: (msg) => new NotFoundError(msg),
    };
}

let instance = null;
function getDefault() {
    if (!instance) instance = createOnHoldWithdrawService(errorsFromHandler());
    return instance;
}

module.exports = {
    withdraw: (input) => getDefault().withdraw(input),
    createOnHoldWithdrawService,
    nextStatus,
    customerMessage,
};
