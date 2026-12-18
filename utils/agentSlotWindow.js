'use strict';

/**
 * Agent home slots (GET /agent/agentBookingFilters?filterType=slots): which hour slot a
 * booking belongs to. The slot query reads all slots of the day at once, and this is the
 * JS twin of the time-window part of agentSlotWhere (controllers/Agent/agents.js): MySQL
 * TIME comparison, NULL never fits.
 */

/** Seconds since midnight of a MySQL TIME value ("HH:MM" or "HH:MM:SS"); null when absent. */
function timeOfDaySeconds(value) {
    if (value == null || value === '') return null;
    const match = /^(-?)(\d+):(\d{2})(?::(\d{2}))?/.exec(String(value));
    if (!match) return null;
    const seconds = Number(match[2]) * 3600 + Number(match[3]) * 60 + Number(match[4] || 0);
    return match[1] === '-' ? -seconds : seconds;
}

/**
 * Whether a booking that already matched the day's slot query (shop, phase and date) fits
 * the slot [slotFrom, slotTo) — the hour its window starts in: pickup phase → its collection window; later phases → their
 * delivery window (with or without a day, as in agentSlotWhere).
 * @param {object} plain booking row (plain object)
 * @param {string} slotFrom "HH:MM"
 * @param {string} slotTo "HH:MM"
 * @param {{ withDay: boolean, pickupStatuses: number[], postPickupStatuses: number[] }} rules
 */
function bookingFitsAgentSlot(plain, slotFrom, slotTo, { withDay, pickupStatuses, postPickupStatuses }) {
    const status = Number(plain.bookingStatusId);
    let fromValue;
    if (pickupStatuses.includes(status)) {
        fromValue = plain.collectionTimeFrom;
    } else if (postPickupStatuses.includes(status)) {
        fromValue = plain.deliveryTimeFrom;
    } else {
        return false;
    }
    const from = timeOfDaySeconds(fromValue);
    if (from == null) return false;
    // The slot a window starts in (a 2-hour window belongs to the hour it begins).
    return from >= timeOfDaySeconds(slotFrom) && from < timeOfDaySeconds(slotTo);
}

module.exports = { timeOfDaySeconds, bookingFitsAgentSlot };
