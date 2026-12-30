const { ValidationError } = require('../middlewares/universalErrorHandler');

/**
 * After a failed pickup the order waits for the customer (or the shop, on the
 * customer's behalf) to pick a new collection time. Until then nobody may set
 * off for it again: "On the way" / "Arrived" on the old slot would open a new
 * attempt (and a possible fee) the customer never agreed to.
 *
 * The apps also hide these buttons, but only the server can enforce it for
 * every app version and every screen.
 */
const AWAITING_CUSTOMER_RESCHEDULE = 'AWAITING_CUSTOMER_RESCHEDULE';
const DELIVERY_FAILED = 15;

function isPickupAwaitingReschedule(row) {
    if (!row) return false;
    const v = row.pickupRescheduleRequired;
    return v === true || Number(v) === 1;
}

function assertPickupNotAwaitingReschedule(row, bookingId) {
    if (!isPickupAwaitingReschedule(row)) return;
    throw new ValidationError(
        "Pickup failed. You can't continue until the customer reschedules this order.",
        {
            code: AWAITING_CUSTOMER_RESCHEDULE,
            bookingId: Number(bookingId || row.id),
            bookingStatusId: row.bookingStatusId,
            pickupRescheduleRequired: true,
        }
    );
}

/**
 * No driver is named for a failed pickup / delivery until there is a new time:
 * who is free depends on the slot the customer picks.
 */
function assertLegAssignable(row, legs) {
    const failed = legs.includes('pickup') && isPickupAwaitingReschedule(row)
        ? 'Pickup'
        : legs.includes('delivery') && Number(row?.bookingStatusId) === DELIVERY_FAILED
            ? 'Delivery'
            : null;
    if (!failed) return;
    throw new ValidationError(
        `${failed} failed. You can assign a driver after the customer picks a new time.`,
        {
            code: AWAITING_CUSTOMER_RESCHEDULE,
            bookingId: Number(row.id),
            bookingStatusId: row.bookingStatusId,
            pickupRescheduleRequired: isPickupAwaitingReschedule(row),
        }
    );
}

module.exports = {
    assertLegAssignable,
    AWAITING_CUSTOMER_RESCHEDULE,
    isPickupAwaitingReschedule,
    assertPickupNotAwaitingReschedule,
};
