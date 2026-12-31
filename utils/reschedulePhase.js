'use strict';

/**
 * Booking statuses after the laundry was collected, where a customer reschedule can only move
 * the delivery slot (the collection already happened). Same set the reschedule fee uses for its
 * post-pickup phase. Processing (11) is in it: the items are being cleaned, so the order can no
 * longer be cancelled, but the customer may still need another delivery time.
 */
const POST_PICKUP_RESCHEDULE_STATUS_IDS = Object.freeze([4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15]);

function isPostPickupRescheduleStatus(statusId) {
    return POST_PICKUP_RESCHEDULE_STATUS_IDS.includes(Number(statusId));
}

module.exports = { POST_PICKUP_RESCHEDULE_STATUS_IDS, isPostPickupRescheduleStatus };
