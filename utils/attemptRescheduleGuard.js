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

module.exports = {
    AWAITING_CUSTOMER_RESCHEDULE,
    isPickupAwaitingReschedule,
    assertPickupNotAwaitingReschedule,
};
