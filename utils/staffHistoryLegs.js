'use strict';

/**
 * Order history for a field driver (shop employee): each order is judged by
 * the driver's OWN legs (pickup / delivery), not by the whole order's status.
 * A pickup driver whose pickup is done sees "Completed" even while the shop is
 * still washing the order. Pure (no models) so CI tests need no database.
 */

/** Pickup leg still running: Awaiting Collection … In Transit to Facility. */
const PICKUP_LIVE_STATUSES = [3, 4, 5, 6, 7];
/** Delivery leg running: ready at facility … Delivery Failed (to retry). */
const DELIVERY_LIVE_STATUSES = [12, 13, 14, 15];
/** Statuses that mean the delivery happened. */
const DELIVERED_STATUSES = [16, 17, 21];
const CANCELLED_STATUS = 19;
const AWAITING_COLLECTION = 3;
const DELIVERY_FAILED = 15;

/** Columns the classifier reads (also used to select light rows). */
const STAFF_HISTORY_COLUMNS = [
    'id',
    'bookingStatusId',
    'pickupRescheduleRequired',
    'driverId',
    'deliveryDriverId',
    'pickupCompletedByUserId',
    'pickupCompletedAt',
    'deliveryCompletedByUserId',
    'deliveryCompletedAt',
];

function same(a, b) {
    return a != null && b != null && Number(a) === Number(b);
}

/**
 * @returns {null | {
 *   bucket: 'active'|'completed'|'cancelled',
 *   pickupFailed: boolean,
 *   deliveryFailed: boolean,
 *   legs: Array<{ leg: 'pickup'|'delivery', state: 'done'|'live', at: string|null }>,
 *   title: string,
 * }} null when nothing on this order is the driver's own work.
 */
function classifyStaffHistory(row, staffUserId) {
    const sid = Number(staffUserId);
    const status = Number(row.bookingStatusId);

    const pickupDone =
        same(row.pickupCompletedByUserId, sid) ||
        (row.pickupCompletedByUserId == null &&
            same(row.driverId, sid) &&
            status > 7 &&
            status !== CANCELLED_STATUS);
    const pickupLive =
        !pickupDone &&
        row.pickupCompletedByUserId == null &&
        same(row.driverId, sid) &&
        PICKUP_LIVE_STATUSES.includes(status);

    const deliveryDone =
        same(row.deliveryCompletedByUserId, sid) ||
        (row.deliveryCompletedByUserId == null &&
            same(row.deliveryDriverId, sid) &&
            DELIVERED_STATUSES.includes(status));
    const deliveryLive =
        !deliveryDone &&
        row.deliveryCompletedByUserId == null &&
        !row.deliveryCompletedAt &&
        same(row.deliveryDriverId, sid) &&
        DELIVERY_LIVE_STATUSES.includes(status);

    const legs = [];
    if (pickupDone) legs.push({ leg: 'pickup', state: 'done', at: row.pickupCompletedAt || null });
    else if (pickupLive) legs.push({ leg: 'pickup', state: 'live', at: null });
    if (deliveryDone) legs.push({ leg: 'delivery', state: 'done', at: row.deliveryCompletedAt || null });
    else if (deliveryLive) legs.push({ leg: 'delivery', state: 'live', at: null });

    const anyLive = pickupLive || deliveryLive;
    const anyDone = pickupDone || deliveryDone;

    let bucket;
    if (anyLive) bucket = 'active';
    else if (anyDone) bucket = 'completed';
    else if (status === CANCELLED_STATUS && same(row.driverId, sid)) {
        // Their pickup job was called off before they did it.
        bucket = 'cancelled';
    } else return null;

    let title;
    if (bucket === 'completed') {
        if (pickupDone && deliveryDone) title = 'Completed';
        else if (pickupDone) title = 'Pickup completed';
        else title = 'Delivery completed';
    } else if (bucket === 'cancelled') {
        title = 'Cancelled';
    } else {
        title = null; // active: the order's own live status says what is next
    }

    return {
        bucket,
        pickupFailed:
            pickupLive && status === AWAITING_COLLECTION && Number(row.pickupRescheduleRequired) === 1,
        deliveryFailed: deliveryLive && status === DELIVERY_FAILED,
        legs,
        title,
    };
}

/** Same filter names as the shop-wide history. */
function staffHistoryMatches(view, filter) {
    if (!view) return false;
    switch (filter) {
        case 'active':
            return view.bucket === 'active';
        case 'completed':
            return view.bucket === 'completed';
        case 'cancelled':
            return view.bucket === 'cancelled';
        case 'on_hold':
            // A driver's own leg is never "on hold": that is the shop's step.
            return false;
        case 'pickup_failed':
            return view.pickupFailed;
        case 'delivery_failed':
            return view.deliveryFailed;
        case 'all':
        default:
            return true;
    }
}

module.exports = {
    PICKUP_LIVE_STATUSES,
    DELIVERY_LIVE_STATUSES,
    CANCELLED_STATUS,
    STAFF_HISTORY_COLUMNS,
    classifyStaffHistory,
    staffHistoryMatches,
};
