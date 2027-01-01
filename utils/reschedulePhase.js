'use strict';

/**
 * Where an order is when its customer wants another time.
 *
 * Trips: from "I'm on the way" until the laundry is collected (4, 5) or delivered (13, 14) a
 * driver is out for this order. Moving that slot ends the trip, so it costs a fee. Every other
 * status is free: nobody has set off.
 */
const TRIPS = Object.freeze({
    4: Object.freeze({ leg: 'pickup', atDoor: false }),
    5: Object.freeze({ leg: 'pickup', atDoor: true }),
    13: Object.freeze({ leg: 'delivery', atDoor: false }),
    14: Object.freeze({ leg: 'delivery', atDoor: true }),
});

/** Statuses where the laundry was collected: only the delivery slot can move. */
const POST_PICKUP_RESCHEDULE_STATUS_IDS = Object.freeze([6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);

/** Status an order goes back to when its trip ends because the customer moved the slot. */
const STATUS_AFTER_TRIP = Object.freeze({ pickup: 3, delivery: 12 });

/** booking_reschedules.phase of a reschedule that ended a trip. */
const TRIP_PHASES = Object.freeze({
    pickup: ['pickup_trip', 'pickup_door'],
    delivery: ['delivery_trip', 'delivery_door'],
});

function isPostPickupRescheduleStatus(statusId) {
    return POST_PICKUP_RESCHEDULE_STATUS_IDS.includes(Number(statusId));
}

/** The trip a driver is on for this order now: { leg, atDoor }, or null. */
function activeTrip(statusId) {
    return TRIPS[Number(statusId)] || null;
}

/** The trip this reschedule would end, or null (moving only the delivery during a collection). */
function tripEndedBy(statusId, { deliveryOnly = false } = {}) {
    const trip = activeTrip(statusId);
    return trip && !(trip.leg === 'pickup' && deliveryOnly) ? trip : null;
}

/** Value for booking_reschedules.phase. */
function reschedulePhaseName(statusId, trip) {
    if (trip) return TRIP_PHASES[trip.leg][trip.atDoor ? 1 : 0];
    return [1, 2, 3].includes(Number(statusId)) ? 'pickup' : 'delivery';
}

module.exports = {
    POST_PICKUP_RESCHEDULE_STATUS_IDS,
    STATUS_AFTER_TRIP,
    TRIP_PHASES,
    isPostPickupRescheduleStatus,
    activeTrip,
    tripEndedBy,
    reschedulePhaseName,
};
