'use strict';

/**
 * An order's pickup and delivery as calendar events, for three readers:
 *  - customer: the app's "Add to calendar" button and the .ics on emails;
 *  - shop: the shop / driver subscription feed (calendarFeedService).
 *
 * Booking times are wall clock in the order's operational time zone
 * (booking.operationalTimeZone, else its zone's). Events carry real instants
 * (UTC), so every calendar shows them in its own zone.
 *
 * Event UIDs are stable per order and leg, so a later .ics with a higher
 * SEQUENCE updates (or cancels) the same event instead of adding a new one.
 */

const moment = require('moment-timezone');
const { buildIcs } = require('../../utils/icsCalendar');

const BRAND = 'Just Dry Cleans';
const UID_DOMAIN = 'justdrycleans.com';
const ORGANIZER_EMAIL = 'noreply@justdrycleans.com';
const CANCELLED_STATUS_IDS = [19, 21];
const DEFAULT_ALARM_MINUTES = 60;
/** SEQUENCE: seconds since this instant, so a later .ics always has a higher one. */
const SEQUENCE_EPOCH = Date.UTC(2026, 0, 1);

function models() {
    return require('../../models');
}

/** '2026-12-02', Date(2026-12-02T00:00Z) or '2026-12-02 00:00:00' -> '2026-12-02' (stored at UTC midnight). */
function datePart(value) {
    if (!value) return null;
    if (typeof value === 'string') return value.length >= 10 ? value.slice(0, 10) : null;
    const d = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(d.getTime())) return null;
    return d.toISOString().slice(0, 10);
}

/** 'HH:mm:ss' | 'HH:mm' -> 'HH:mm' */
function hm(value) {
    const s = String(value || '').trim();
    return /^\d{1,2}:\d{2}/.test(s) ? s.slice(0, 5).padStart(5, '0') : null;
}

/**
 * A wall-clock window in `tz` as instants. A window ending at or before its
 * start (e.g. 22:00–00:00) ends the next day. Null when date or time is missing.
 */
function windowInstants(date, from, to, tz) {
    const day = datePart(date);
    const a = hm(from);
    const b = hm(to) || a;
    if (!day || !a || !tz) return null;
    const start = moment.tz(`${day} ${a}`, 'YYYY-MM-DD HH:mm', true, tz);
    let end = moment.tz(`${day} ${b}`, 'YYYY-MM-DD HH:mm', true, tz);
    if (!start.isValid() || !end.isValid()) return null;
    if (!end.isAfter(start)) end = end.add(1, 'day');
    return { start: start.toDate(), end: end.toDate(), day, from: a, to: b };
}

function formatAddress(addr) {
    if (!addr) return '';
    const flat = addr.apartmentNumber ? `Flat ${addr.apartmentNumber}` : '';
    const hotel = addr.hotelName || '';
    // Street lines often already end with the town / postcode: list each part once.
    const seen = new Set();
    return [hotel, flat, addr.streetAddress, addr.district, addr.postalcode]
        .flatMap((x) => String(x || '').split(','))
        .map((x) => x.trim())
        .filter((x) => {
            const k = x.toLowerCase();
            if (!x || seen.has(k)) return false;
            seen.add(k);
            return true;
        })
        .join(', ');
}

/** How the order's own clock is named for people: 'UK time', else the zone's city. */
function zoneLabel(tz) {
    if (!tz) return '';
    if (tz === 'Europe/London') return 'UK time';
    const city = String(tz).split('/').pop().replace(/_/g, ' ');
    return `${city} time`;
}

function sequenceAt(at = new Date()) {
    const t = at instanceof Date ? at.getTime() : new Date(at).getTime();
    return Math.max(0, Math.floor((t - SEQUENCE_EPOCH) / 1000));
}

function legUid(bookingId, leg) {
    return `order-${bookingId}-${leg}@${UID_DOMAIN}`;
}

function isCancelled(b) {
    return CANCELLED_STATUS_IDS.includes(Number(b?.bookingStatusId));
}

function personName(u) {
    return [u?.firstName, u?.lastName].map((x) => String(x || '').trim()).filter(Boolean).join(' ');
}

/**
 * The order's two legs as events (pure).
 *
 * @param {object} b booking with pickupAddress, dropOffAddress, customer, driver,
 *   deliveryDriver (plain or model)
 * @param {object} ctx
 * @param {string} ctx.tz IANA zone of the order's slots
 * @param {'customer'|'shop'} [ctx.audience]
 * @param {string} [ctx.shopName]
 * @param {{name:string}[]} [ctx.services]
 * @param {'pickup'|'delivery'|null} [ctx.only] one leg only (driver feeds)
 * @param {number} [ctx.alarmMinutes]
 */
function bookingEvents(b, ctx) {
    const audience = ctx.audience || 'customer';
    const ref = b.orderTrackId || String(b.id);
    const services = (ctx.services || []).map((s) => s.name).filter(Boolean);
    const cancelled = isCancelled(b);
    const alarmMinutes = ctx.alarmMinutes === undefined ? DEFAULT_ALARM_MINUTES : ctx.alarmMinutes;
    const pickupAddr = formatAddress(b.pickupAddress);
    const dropAddr = formatAddress(b.dropOffAddress) || pickupAddr;
    const customerFirst = String(b.customer?.firstName || '').trim();

    const legs = [
        {
            leg: 'pickup',
            w: windowInstants(b.collectionDate, b.collectionTimeFrom, b.collectionTimeTo, ctx.tz),
            location: pickupAddr,
            how: b.driverInstructionOptions,
            staff: personName(b.driver),
        },
        {
            leg: 'delivery',
            w: windowInstants(b.deliveryDate, b.deliveryTimeFrom, b.deliveryTimeTo, ctx.tz),
            location: dropAddr,
            how: b.driverInstructionOptions1,
            staff: personName(b.deliveryDriver),
        },
    ];

    return legs
        .filter((l) => l.w && (!ctx.only || ctx.only === l.leg))
        .map((l) => {
            const Leg = l.leg === 'pickup' ? 'Pickup' : 'Delivery';
            const windowText = `${l.w.from}–${l.w.to}`;
            let summary;
            let description;
            if (audience === 'shop') {
                summary = `${Leg} #${ref}${customerFirst ? ` · ${customerFirst}` : ''}`;
                description = [
                    `${Leg} window ${windowText} ${zoneLabel(ctx.tz)}`,
                    services.length ? `Services: ${services.join(', ')}` : null,
                    l.how ? `Instructions: ${l.how}` : null,
                    b.driverInstruction ? `Note: ${b.driverInstruction}` : null,
                    `Assigned to: ${l.staff || 'Not assigned yet'}`,
                    `Open order #${ref} in the ${BRAND} shop app for details.`,
                ];
            } else {
                summary = `${BRAND} ${l.leg} · Order #${ref}`;
                description = [
                    // The event itself shows in the phone's own time; this line is the
                    // booked window, so it says whose clock it is.
                    `${Leg} window ${windowText} ${zoneLabel(ctx.tz)}`,
                    services.length ? `Services: ${services.join(', ')}` : null,
                    ctx.shopName ? `Shop: ${ctx.shopName}` : null,
                    l.leg === 'pickup' ? 'Please have your items ready.' : 'Your clean items are on the way in this window.',
                    `Manage or reschedule order #${ref} in the ${BRAND} app.`,
                ];
            }
            return {
                uid: legUid(b.id, l.leg),
                leg: l.leg,
                zoneDay: l.w.day,
                zoneWindow: windowText,
                start: l.w.start,
                end: l.w.end,
                summary: cancelled ? `Cancelled: ${summary}` : summary,
                description: description.filter(Boolean).join('\n'),
                location: l.location,
                status: cancelled ? 'CANCELLED' : 'CONFIRMED',
                alarmMinutes: cancelled ? null : alarmMinutes,
            };
        });
}

/**
 * What a customer's calendar was last told about the order: changes to any
 * part of it mean the calendar needs an update.
 */
function fingerprint(b) {
    if (isCancelled(b)) return 'cancelled';
    return [
        datePart(b.collectionDate), hm(b.collectionTimeFrom), hm(b.collectionTimeTo),
        datePart(b.deliveryDate), hm(b.deliveryTimeFrom), hm(b.deliveryTimeTo),
    ].join('|');
}

const BOOKING_ATTRIBUTES = [
    'id', 'orderTrackId', 'customerId', 'bookingStatusId', 'zoneId', 'operationalTimeZone',
    'collectionDate', 'collectionTimeFrom', 'collectionTimeTo',
    'deliveryDate', 'deliveryTimeFrom', 'deliveryTimeTo',
    'driverInstruction', 'driverInstructionOptions', 'driverInstructionOptions1',
    'laundryShopId', 'driverId', 'deliveryDriverId', 'updatedAt',
];

function bookingIncludes(db) {
    const addr = ['id', 'streetAddress', 'district', 'postalcode', 'apartmentNumber', 'hotelName'];
    return [
        { model: db.addressDb, as: 'pickupAddress', attributes: addr, required: false },
        { model: db.addressDb, as: 'dropOffAddress', attributes: addr, required: false },
        { model: db.users, as: 'customer', attributes: ['id', 'firstName', 'email'], required: false, paranoid: false },
        { model: db.users, as: 'driver', attributes: ['id', 'firstName', 'lastName'], required: false, paranoid: false },
        { model: db.users, as: 'deliveryDriver', attributes: ['id', 'firstName', 'lastName'], required: false, paranoid: false },
    ];
}

/** Shop names by addressDb id (bussinessInformations.shopAddressId). */
async function shopNames(shopAddressIds, db) {
    const ids = [...new Set(shopAddressIds.filter(Boolean).map(Number))];
    const map = new Map();
    if (!ids.length) return map;
    const { Op } = require('sequelize');
    const rows = await db.bussinessInformation.findAll({
        where: { shopAddressId: { [Op.in]: ids } },
        attributes: ['shopAddressId', 'shopName'],
    });
    for (const r of rows) if (r.shopName) map.set(Number(r.shopAddressId), r.shopName);
    return map;
}

async function servicesFor(bookingIds) {
    const { servicesForBookings } = require('../Customer/recurringTipService');
    return servicesForBookings(bookingIds);
}

async function timeZoneFor(b) {
    const { resolveBookingOperationalTimeZone } = require('../../utils/countryTimeZone');
    return resolveBookingOperationalTimeZone(b);
}

/**
 * Load one order with everything its events need. Null when it does not exist
 * or (with customerId) is not that customer's.
 */
async function loadBookingCalendar(bookingId, { customerId = null } = {}, deps = {}) {
    const db = deps.models || models();
    const where = { id: Number(bookingId) };
    if (customerId != null) where.customerId = Number(customerId);
    const b = await db.booking.findOne({ where, attributes: BOOKING_ATTRIBUTES, include: bookingIncludes(db) });
    if (!b) return null;
    const [tz, services, names] = await Promise.all([
        (deps.timeZoneFor || timeZoneFor)(b),
        (deps.servicesFor || servicesFor)([b.id]),
        (deps.shopNames || shopNames)([b.laundryShopId], db),
    ]);
    return {
        booking: b,
        tz,
        services: services.get(Number(b.id)) || [],
        shopName: names.get(Number(b.laundryShopId)) || null,
    };
}

/** JSON for the customer app's "Add to calendar" (device calendar). */
function customerCalendarJson(loaded, now = new Date()) {
    const { booking: b, tz } = loaded;
    const events = bookingEvents(b, { ...loaded, audience: 'customer' });
    return {
        bookingId: b.id,
        orderNumber: b.orderTrackId || String(b.id),
        timeZone: tz,
        zoneLabel: zoneLabel(tz),
        cancelled: isCancelled(b),
        events: events.map((e) => ({
            id: e.uid,
            leg: e.leg,
            title: e.summary,
            description: e.description,
            location: e.location,
            start: e.start.toISOString(),
            end: e.end.toISOString(),
            alarmMinutes: e.alarmMinutes,
            // The booked window on the order's own clock (e.g. 09:00–11:00 UK time).
            zoneWindow: e.zoneWindow,
            past: e.end.getTime() <= now.getTime(),
        })),
    };
}

/**
 * The .ics for a customer email. method REQUEST (new or changed) or CANCEL,
 * with organizer and the customer as attendee so mail apps update the event
 * they already added instead of adding another.
 */
function customerIcs(loaded, { method = 'REQUEST', now = new Date(), sequence = null } = {}) {
    const { booking: b } = loaded;
    const cancel = method === 'CANCEL' || isCancelled(b);
    const events = bookingEvents(b, { ...loaded, audience: 'customer' });
    const email = b.customer?.email || null;
    return buildIcs(events, {
        method: cancel ? 'CANCEL' : 'REQUEST',
        sequence: Number.isInteger(sequence) ? sequence : sequenceAt(now),
        now,
        organizer: { email: ORGANIZER_EMAIL, name: BRAND },
        attendee: email ? { email, name: b.customer?.firstName || null } : null,
    });
}

/** Base64 ZeptoMail attachment for an .ics (METHOD is inside the file). */
function icsAttachment(ics, { filename = 'order.ics' } = {}) {
    return {
        content: Buffer.from(ics, 'utf8').toString('base64'),
        filename,
        content_type: 'text/calendar',
    };
}

module.exports = {
    BRAND,
    CANCELLED_STATUS_IDS,
    BOOKING_ATTRIBUTES,
    bookingIncludes,
    datePart,
    hm,
    windowInstants,
    formatAddress,
    sequenceAt,
    zoneLabel,
    legUid,
    isCancelled,
    bookingEvents,
    fingerprint,
    shopNames,
    servicesFor,
    timeZoneFor,
    loadBookingCalendar,
    customerCalendarJson,
    customerIcs,
    icsAttachment,
};
