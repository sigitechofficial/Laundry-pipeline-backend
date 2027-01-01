'use strict';

/**
 * The customer moved the slot while a driver was out for it. The driver must stop at once, the
 * shop has to plan the new time, and the customer gets what it cost in writing.
 */

/** Error code: the fee started (or went up) after the customer opened the order. */
const RESCHEDULE_ON_THE_ROAD_CODE = 'RESCHEDULE_FEE_CHANGED';
/** The shop app closes the order's screens on this type and shows its message (all versions). */
const DROP_ORDER_EVENT = 'orderReassignedFromYou';

/** Words for everybody (pure). */
function tripEndedMessages({ orderLabel, leg, atDoor = false, newSlot, feeText = '', charged = false, driverLate = false }) {
    const what = leg === 'delivery' ? 'delivery' : 'collection';
    const slot = newSlot ? ` New time: ${newSlot}.` : '';
    let money = ' There is no charge.';
    if (feeText) {
        money = charged
            ? ` Our driver was already ${atDoor ? 'at your door' : 'on the way'}, so ${feeText} was charged to your card.`
            : ` Our driver was already ${atDoor ? 'at your door' : 'on the way'}, so ${feeText} will be added to your next payment.`;
    } else if (driverLate) {
        money = ' Sorry our driver was late: there is no charge.';
    }
    return {
        driver: {
            title: `Stop: ${what} time changed`,
            body: `The customer changed the ${what} time of order #${orderLabel}. Do not go there now.${slot}${leg === 'delivery' ? ' Take the items back to the shop.' : ''}`,
        },
        owner: {
            title: `New ${what} time — assign a driver`,
            body: `The customer changed the ${what} time of order #${orderLabel} while the driver was out.${slot} Assign a driver who is free then.${leg === 'delivery' ? ' The items come back to the shop.' : ''}`,
        },
        customer: {
            title: `Your new ${what} time is saved`,
            body: `Order #${orderLabel}.${slot}${money}`,
        },
    };
}

/** Never throws. `deps`: sendEvent, sendNotification. */
async function notifyTripEndedByCustomer(info, deps) {
    const { bookingId, driverId, ownerId, customerId } = info;
    const words = tripEndedMessages({ ...info, orderLabel: info.orderTrackId || String(bookingId) });
    const attempt = async (what, fn) => {
        try { await fn(); } catch (err) { console.error(`[tripEnded] ${what} failed:`, err?.message || err); }
    };
    const data = { bookingId: Number(bookingId), orderTrackId: String(info.orderTrackId || ''), assignmentType: info.leg };
    const driver = Number(driverId) || null;
    const owner = Number(ownerId) || null;
    const jobs = [];
    if (driver) {
        jobs.push(
            attempt('driver socket', () => deps.sendEvent(driver, { type: DROP_ORDER_EVENT, data: { ...data, message: words.driver.body } })),
            attempt('driver push', () => deps.sendNotification(driver, words.driver.title, words.driver.body, { ...data, type: DROP_ORDER_EVENT, message: words.driver.body }))
        );
    }
    if (owner) {
        jobs.push(
            attempt('owner socket', () => deps.sendEvent(owner, { type: 'staffJobReturned', data: { ...data, action: 'customer_moved', message: words.owner.body } })),
            attempt('owner push', () => deps.sendNotification(owner, words.owner.title, words.owner.body, { ...data, eventType: 'booking_rescheduled_by_customer' }))
        );
    }
    if (customerId) {
        jobs.push(attempt('customer push', () => deps.sendNotification(customerId, words.customer.title, words.customer.body, { ...data, eventType: 'reschedule_saved' })));
    }
    await Promise.all(jobs);
}

module.exports = { RESCHEDULE_ON_THE_ROAD_CODE, DROP_ORDER_EVENT, tripEndedMessages, notifyTripEndedByCustomer };
