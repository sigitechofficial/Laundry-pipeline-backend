'use strict';

/** Pure helpers for the shop employee page (no models: safe in CI tests). */

/** Order is over: nothing more for a driver to do on it. */
const FINISHED_STATUS_IDS = [16, 17, 19, 21, 23];
/** Up to and including "In Transit to Facility": the pickup leg is still running. */
const LAST_PICKUP_LEG_STATUS = 7;
const LIST_LIMIT = 100;

function fullName(first, last, fallback = '') {
    return [first, last].filter(Boolean).join(' ').trim() || fallback;
}

function toNumber(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
}

function latestDate(...values) {
    let best = null;
    for (const value of values) {
        if (!value) continue;
        const d = new Date(value);
        if (Number.isNaN(d.getTime())) continue;
        if (!best || d > best) best = d;
    }
    return best;
}

/**
 * Which legs of an order the employee still has to do.
 * Pure so it can be tested without a database.
 */
function pendingLegs(row, employeeId) {
    const id = Number(employeeId);
    const statusId = Number(row.bookingStatusId);
    if (FINISHED_STATUS_IDS.includes(statusId)) return [];
    const legs = [];
    if (Number(row.driverId) === id && statusId <= LAST_PICKUP_LEG_STATUS) legs.push('pickup');
    if (Number(row.deliveryDriverId) === id && !row.deliveryCompletedAt) legs.push('delivery');
    return legs;
}

/** Legs of a finished-or-running order this employee has already done. */
function doneLegs(row, employeeId) {
    const id = Number(employeeId);
    const statusId = Number(row.bookingStatusId);
    const legs = [];
    const pickupBy = row.pickupCompletedByUserId != null
        ? Number(row.pickupCompletedByUserId)
        : (statusId > LAST_PICKUP_LEG_STATUS && ![19].includes(statusId) ? Number(row.driverId) : null);
    if (pickupBy === id) legs.push({ leg: 'pickup', at: row.pickupCompletedAt || null });
    const deliveryBy = row.deliveryCompletedByUserId != null
        ? Number(row.deliveryCompletedByUserId)
        : ([16, 17].includes(statusId) ? Number(row.deliveryDriverId) : null);
    if (deliveryBy === id) legs.push({ leg: 'delivery', at: row.deliveryCompletedAt || null });
    return legs;
}

module.exports = {
    FINISHED_STATUS_IDS,
    LAST_PICKUP_LEG_STATUS,
    LIST_LIMIT,
    fullName,
    toNumber,
    latestDate,
    pendingLegs,
    doneLegs,
};
