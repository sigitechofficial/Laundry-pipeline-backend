'use strict';

/**
 * Is the driver late for the slot the customer booked? Used wherever a late driver makes a
 * change free: cancelling, and moving a slot while the driver is out. A driver who never came
 * counts as late as soon as the slot has been over for longer than the allowed minutes.
 */
const moment = require('moment-timezone');
const { bookingAttempt } = require('../../models');
const { resolveBookingOperationalTimeZone } = require('../../utils/countryTimeZone');

/** Allowed minutes after the slot when the order's no-show policy does not say. */
const DEFAULT_LATE_MINUTES = 15;

/** Minutes after the end of the slot the driver may still come (pure). */
function allowedLateMinutes(noShowConfig) {
    if (!noShowConfig || noShowConfig.waiveFeeIfDriverLate === false) return DEFAULT_LATE_MINUTES;
    const minutes = parseInt(noShowConfig.driverLateSLA, 10);
    return Number.isFinite(minutes) && minutes > 0 ? minutes : 0;
}

function slotOf(bookingData, leg) {
    const pickup = leg === 'pickup';
    const date = pickup ? bookingData.collectionDate : bookingData.deliveryDate;
    const day = date instanceof Date ? moment(date).format('YYYY-MM-DD') : String(date || '').slice(0, 10);
    return {
        day,
        from: pickup ? bookingData.collectionTimeFrom : bookingData.deliveryTimeFrom,
        to: pickup ? bookingData.collectionTimeTo : bookingData.deliveryTimeTo,
    };
}

/**
 * @param {object} bookingData slot, zone / time zone, policySnapshot, noShowPolicyId
 * @param {'pickup'|'delivery'} leg
 * @param {{ now?: Date }} [opts]
 * @returns {Promise<{ late: boolean, minutes: number, beforeWindow: boolean, policyRecord: object|null }>}
 */
async function driverLateness(bookingData, leg, { now = new Date() } = {}) {
    const noShow = require('../Agent/noShowEnforcementService');
    const policyRecord = await noShow.resolveNoShowPolicy(bookingData);
    const none = { late: false, minutes: 0, beforeWindow: false, policyRecord };
    const slot = slotOf(bookingData, leg);
    if (!slot.day || !slot.to) return none;
    const tz = await resolveBookingOperationalTimeZone(bookingData);
    const at = (time) => moment.tz(`${slot.day} ${String(time).slice(0, 5)}`, 'YYYY-MM-DD HH:mm', tz);
    const end = at(slot.to);
    if (!end.isValid()) return none;
    // At the door: what counts is when the driver arrived, not how long they have waited.
    const open = await bookingAttempt.findOne({
        where: { bookingId: bookingData.id, attemptType: leg, status: 'arrived' },
        attributes: ['arrivedAt'],
        order: [['id', 'DESC']],
        raw: true,
    });
    const reference = moment(open?.arrivedAt || now);
    const minutes = Math.max(0, Math.floor(reference.diff(end, 'seconds') / 60));
    return {
        late: minutes > allowedLateMinutes(policyRecord?.noShowConfig),
        minutes,
        beforeWindow: Boolean(slot.from) && moment(now).isBefore(at(slot.from)),
        policyRecord,
    };
}

module.exports = { DEFAULT_LATE_MINUTES, allowedLateMinutes, driverLateness };
