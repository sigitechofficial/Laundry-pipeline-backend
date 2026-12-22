'use strict';

/**
 * Bag tag scan (agent app): a shop user scans the QR on a bag tag and lands on
 * the right screen for that order.
 *
 *   GET /agent/scanTag?code=<scanned text>
 *
 * Who may see what is the same as GET /agent/orderDetailsById:
 *  - the booking must belong to the caller's shop, otherwise 404 (same answer as
 *    an unknown order, so other shops' orders cannot be probed);
 *  - staff without shop-board rights only see bookings assigned to them, and a
 *    delivery-only assignee only from "Completed at facility" (12).
 *
 * The answer says what the app should do next (`action`):
 *  - markReceived  (7)    bags arriving at the shop; canMarkReceived says
 *                         whether this user may mark them received (same rule as
 *                         PATCH /agent/reachedAtDeliveryShopStatus/:bookingId)
 *  - addServices   (8, 9) at the shop: add / review services
 *  - notCollected  (< 7)  pickup not finished yet
 *  - openOrder     other  open the order normally; `message` says why
 */

const { parseBagTagCode } = require('../../utils/bagTagCode');
const {
    ValidationError,
    NotFoundError,
    ForbiddenError,
} = require('../../middlewares/universalErrorHandler');

const NOT_A_TAG = "This isn't a Just Dry Cleans bag tag";
const NOT_FOUND = 'No order for this tag at your shop';

const STATUS_NAMES = {
    1: 'Order Created',
    2: 'Confirmed',
    3: 'Awaiting Collection',
    4: 'Driver Out for PickUp',
    5: 'Driver Reached Pickup',
    6: 'PickingUp and Inspection',
    7: 'In Transit to Facility',
    8: 'Delivered Laundry to Shop',
    9: 'Agent Added the Services',
    10: 'Invoice Generated',
    11: 'Processing',
    12: 'Completed (At Facility)',
    13: 'Out for Delivery',
    14: 'Driver Reached',
    15: 'Delivery Failed',
    16: 'Delivered',
    17: 'Completed',
    18: 'On Hold/Waiting for customer response',
    19: 'Cancelled',
    20: 'Return to Processing',
    21: 'Refunded',
    22: 'Issue Resolving',
    23: 'Issue Resolved',
    24: 'onHold/Waiting for agent response',
};

/** What to do with a scanned bag of a booking in this status. Pure. */
function scanAction(statusId) {
    const s = Number(statusId) || 0;
    if (s === 7) {
        return { action: 'markReceived', message: 'Bags are arriving at the shop.' };
    }
    if (s === 8 || s === 9) {
        return {
            action: 'addServices',
            message: s === 8 ? 'Bags are at the shop: add the services.' : 'Services added: review or change them.',
        };
    }
    if (s >= 1 && s < 7) {
        return {
            action: 'notCollected',
            message: "The driver hasn't finished collecting this order yet.",
        };
    }
    const messages = {
        10: 'The invoice is already created for this order.',
        11: 'This order is being processed.',
        12: 'Cleaning is complete for this order.',
        13: 'This order is out for delivery.',
        14: 'This order is out for delivery.',
        15: 'Delivery failed for this order.',
        16: 'This order has been delivered.',
        17: 'This order is complete.',
        18: 'This order is on hold, waiting for the customer.',
        19: 'This order was cancelled.',
        20: 'This order is back in processing.',
        21: 'This order was refunded.',
        22: 'There is an open issue on this order.',
        23: 'The issue on this order was resolved.',
        24: 'This order is on hold, waiting for the shop.',
    };
    return { action: 'openOrder', message: messages[s] || 'Opening the order.' };
}

/**
 * Staff without shop-board rights only see their own bookings. Pure.
 * @returns {string|null} the refusal message, or null when allowed
 */
function staffAccessError({ canViewBoard, actorId, driverId, deliveryDriverId, statusId }) {
    if (canViewBoard) return null;
    const actor = Number(actorId);
    const pickupMine = driverId != null && Number(driverId) === actor;
    const deliveryMine = deliveryDriverId != null && Number(deliveryDriverId) === actor;
    if (!pickupMine && !deliveryMine) return "This order isn't assigned to you";
    if (deliveryMine && !pickupMine && Number(statusId || 0) < 12) {
        return 'Delivery starts after the shop completes this order at the facility.';
    }
    return null;
}

const defaultDeps = {
    async loadBooking(bookingId, orderTrackId) {
        const { booking, users } = require('../../models');
        return booking.findOne({
            where: { id: bookingId, orderTrackId },
            attributes: [
                'id',
                'orderTrackId',
                'bookingStatusId',
                'laundryShopId',
                'driverId',
                'deliveryDriverId',
                'totalBags',
            ],
            include: [{ model: users, as: 'customer', attributes: ['firstName'] }],
        });
    },
    async resolveShopOwnerUserId(laundryShopId) {
        const { resolveShopOwnerUserId } = require('../Agent/agentWalletService');
        return resolveShopOwnerUserId(laundryShopId);
    },
    /** Same gate as PATCH reachedAtDeliveryShopStatus, run without side effects. */
    async canMarkReceived(req, bookingId) {
        const { requireBookingAssignee } = require('../../middlewares/requireShopOwner');
        const probe = Object.create(req);
        probe.params = { bookingId: String(bookingId) };
        probe.body = {};
        probe.query = {};
        const err = await new Promise((resolve) => {
            requireBookingAssignee({ types: ['pickup'] })(probe, {}, (e) => resolve(e || null));
        });
        return !err;
    },
};

/**
 * @param {object} args
 * @param {string} args.code scanned text
 * @param {object} args.req express request (after validateAccessToken)
 * @param {number|string} args.shopAgentId caller's shop owner id
 * @param {number|string} args.actorId the signed-in user
 * @param {boolean} args.canViewBoard owner / manager / board capabilities
 */
async function scanBagTag({ code, req, shopAgentId, actorId, canViewBoard }, overrides = {}) {
    const deps = { ...defaultDeps, ...overrides };
    const parsed = parseBagTagCode(typeof code === 'string' ? code : '');
    if (!parsed) throw new ValidationError(NOT_A_TAG, { code: 'NOT_A_BAG_TAG' });

    const row = await deps.loadBooking(parsed.bookingId, parsed.orderTrackId);
    if (!row) throw new NotFoundError(NOT_FOUND);

    const ownerId = row.laundryShopId ? await deps.resolveShopOwnerUserId(row.laundryShopId) : null;
    const caller = Number(shopAgentId);
    if (ownerId == null || !Number.isFinite(caller) || Number(ownerId) !== caller) {
        throw new NotFoundError(NOT_FOUND);
    }

    const statusId = Number(row.bookingStatusId) || 0;
    const refusal = staffAccessError({
        canViewBoard,
        actorId,
        driverId: row.driverId,
        deliveryDriverId: row.deliveryDriverId,
        statusId,
    });
    if (refusal) throw new ForbiddenError(refusal);

    const { action, message } = scanAction(statusId);
    const canMarkReceived = action === 'markReceived' ? await deps.canMarkReceived(req, row.id) : false;
    const totalBags = Number(row.totalBags) || null;
    const bag = parsed.bag;

    return {
        bookingId: Number(row.id),
        orderTrackId: row.orderTrackId,
        bag,
        totalBags,
        // A bag number above the order's bag count: likely a reprinted or wrong tag.
        bagOutOfRange: bag != null && totalBags != null && bag > totalBags,
        status: statusId,
        statusName: STATUS_NAMES[statusId] || null,
        action,
        canMarkReceived,
        customerFirstName: row.customer?.firstName || null,
        message,
    };
}

module.exports = { scanBagTag, scanAction, staffAccessError, NOT_A_TAG, NOT_FOUND, STATUS_NAMES };
