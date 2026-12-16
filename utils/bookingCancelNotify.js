'use strict';

/**
 * Tell the shop side that a booking was cancelled (by the customer, or by Just Dry Cleans
 * support from the admin panel).
 *
 * The customer cancel flow used to change the booking to Cancelled (19) without telling
 * anyone, so an assigned shop or driver kept the job on screen and could still go out to
 * collect. Recipients:
 *   - the owner of the shop that has the booking (laundryShopId), or of the shop an admin
 *     targeted while it waits for that shop to accept (adminAssignedShopId);
 *   - the assigned driver, when that is a different user from the owner.
 * Each gets a socket event (removes the order from the open app at once) and a push.
 * A booking still waiting in the open New list has no recipients here: the list only
 * shows status 1, so it drops out on the next refresh.
 */

const CANCELLED_BY_CUSTOMER_EVENT = 'bookingCancelledByCustomer';
/**
 * The shop app drops an order on this socket / push type and shows the `message` it carries,
 * so an admin cancellation uses the same type (with cancelledBy: 'admin' and its own words):
 * apps already installed handle it without an update.
 */
const BOOKING_CANCELLED_EVENT = CANCELLED_BY_CUSTOMER_EVENT;
const CANCELLED_BY = Object.freeze({ CUSTOMER: 'customer', ADMIN: 'admin' });

function toUserId(value) {
    const id = Number(value);
    return Number.isInteger(id) && id > 0 ? id : null;
}

/** The shop address id whose owner is told: the accepted shop first, else the admin target. */
function cancelNotifyShopAddressId(bookingRow) {
    return toUserId(bookingRow?.laundryShopId) || toUserId(bookingRow?.adminAssignedShopId);
}

/** Distinct user ids to tell, shop owner first, then the driver(s). */
function cancelNotifyRecipients({ shopOwnerUserId, driverId, deliveryDriverId }) {
    const ids = [toUserId(shopOwnerUserId), toUserId(driverId), toUserId(deliveryDriverId)].filter(Boolean);
    return [...new Set(ids)];
}

/**
 * Words for the shop owner and driver.
 * @param {object} bookingRow
 * @param {{ cancelledBy?: 'customer'|'admin', collected?: boolean }} [opts]
 *   collected: the laundry is already with the shop (no "do not collect" then).
 */
function cancelNotifyMessage(bookingRow, { cancelledBy = CANCELLED_BY.CUSTOMER, collected = false } = {}) {
    const label = bookingRow?.orderTrackId || String(bookingRow?.id);
    if (cancelledBy === CANCELLED_BY.ADMIN) {
        return {
            title: 'Order cancelled',
            body: `Order #${label} was cancelled by Just Dry Cleans support.${collected ? '' : ' Do not collect it.'}`,
        };
    }
    return {
        title: 'Order cancelled',
        body: `Order #${label} was cancelled by the customer. Do not collect it.`,
    };
}

/**
 * @param {object} bookingRow needs id, orderTrackId, laundryShopId, adminAssignedShopId, driverId
 *   (and deliveryDriverId for an admin cancellation)
 * @param {object} deps
 * @param {(addressId: number) => Promise<number|null>} deps.findShopOwnerUserId
 * @param {(userId: number, event: object) => Promise<any>} deps.sendEvent
 * @param {(userId: number, title: string, body: string, data: object) => Promise<any>} deps.sendNotification
 * @param {{ cancelledBy?: 'customer'|'admin', collected?: boolean }} [opts]
 * @returns {Promise<number[]>} the user ids that were told. Never throws.
 */
async function notifyShopOfCancellation(bookingRow, deps, opts = {}) {
    const cancelledBy = opts.cancelledBy === CANCELLED_BY.ADMIN ? CANCELLED_BY.ADMIN : CANCELLED_BY.CUSTOMER;
    try {
        const shopAddressId = cancelNotifyShopAddressId(bookingRow);
        const shopOwnerUserId = shopAddressId ? await deps.findShopOwnerUserId(shopAddressId) : null;
        const recipients = cancelNotifyRecipients({
            shopOwnerUserId,
            driverId: bookingRow?.driverId,
            // The customer flow has always told the collection driver only.
            deliveryDriverId: cancelledBy === CANCELLED_BY.ADMIN ? bookingRow?.deliveryDriverId : null,
        });
        if (!recipients.length) return [];

        const bookingId = Number(bookingRow.id);
        const { title, body } = cancelNotifyMessage(bookingRow, { cancelledBy, collected: opts.collected === true });
        const extra = cancelledBy === CANCELLED_BY.ADMIN ? { cancelledBy } : {};
        await Promise.all(
            recipients.map(async (userId) => {
                try {
                    await deps.sendEvent(userId, {
                        type: BOOKING_CANCELLED_EVENT,
                        data: { bookingId, message: body, ...extra },
                    });
                } catch (err) {
                    console.error(`[cancel] socket to user ${userId} failed:`, err?.message || err);
                }
                try {
                    await deps.sendNotification(userId, title, body, {
                        bookingId: String(bookingId),
                        orderTrackId: String(bookingRow.orderTrackId || ''),
                        type: BOOKING_CANCELLED_EVENT,
                        message: body,
                        ...extra,
                    });
                } catch (err) {
                    console.error(`[cancel] push to user ${userId} failed:`, err?.message || err);
                }
            })
        );
        return recipients;
    } catch (err) {
        console.error('[cancel] shop notification failed:', err?.message || err);
        return [];
    }
}

/** The customer cancelled (customer app). */
function notifyShopOfCustomerCancellation(bookingRow, deps) {
    return notifyShopOfCancellation(bookingRow, deps, { cancelledBy: CANCELLED_BY.CUSTOMER });
}

/** Just Dry Cleans support cancelled it from the admin panel. */
function notifyShopOfAdminCancellation(bookingRow, deps, { collected = false } = {}) {
    return notifyShopOfCancellation(bookingRow, deps, { cancelledBy: CANCELLED_BY.ADMIN, collected });
}

/**
 * Words for the customer when support cancelled the order (never "you cancelled").
 * @param {object} bookingRow id, orderTrackId
 * @param {{ refundAmount?: number, holdReleased?: boolean, currencySymbol?: string }} money
 */
function adminCancelCustomerMessage(bookingRow, { refundAmount = 0, holdReleased = false, creditReturned = 0, currencySymbol = '' } = {}) {
    const label = bookingRow?.orderTrackId || String(bookingRow?.id);
    const parts = [`Your order #${label} was cancelled by Just Dry Cleans support.`];
    const refund = Math.round((Number(refundAmount) || 0) * 100) / 100;
    if (refund > 0) {
        parts.push(`${currencySymbol}${refund.toFixed(2)} is being refunded to your card; it can take a few working days to appear.`);
    } else if (holdReleased) {
        parts.push('The hold on your card has been released.');
    }
    const credit = Math.round((Number(creditReturned) || 0) * 100) / 100;
    if (credit > 0) parts.push(`${currencySymbol}${credit.toFixed(2)} is back in your credit.`);
    parts.push('No cancellation fee applies.');
    return { title: 'Order cancelled', body: parts.join(' ') };
}

module.exports = {
    CANCELLED_BY_CUSTOMER_EVENT,
    BOOKING_CANCELLED_EVENT,
    CANCELLED_BY,
    cancelNotifyShopAddressId,
    cancelNotifyRecipients,
    cancelNotifyMessage,
    notifyShopOfCancellation,
    notifyShopOfCustomerCancellation,
    notifyShopOfAdminCancellation,
    adminCancelCustomerMessage,
};
