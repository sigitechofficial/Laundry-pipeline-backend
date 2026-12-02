'use strict';

/**
 * Keeps the customer's calendar right when an order's times change or it is
 * cancelled, whoever changed it (customer reschedule, shop, admin, no-show,
 * recurring generation …).
 *
 * The confirmation email records what the customer's calendar was sent
 * (bookingCalendarStates.fingerprint). Every few minutes, orders changed since
 * the last look are compared with that record; when pickup / delivery times
 * differ, the customer gets an email with an updated .ics (same event UIDs,
 * higher SEQUENCE, so calendars move the existing events) and a push saying to
 * update the calendar. A cancelled order gets an email with a CANCEL .ics (its
 * cancellation push already exists). Each change is announced once: the record
 * is moved forward with a compare-and-set before anything is sent, so two
 * servers never both send it.
 */

const { Op } = require('sequelize');
const cal = require('./bookingCalendarService');

const JOB_INTERVAL_MS = 5 * 60 * 1000;
/** Look-back of each scan; overlaps the interval so nothing falls between scans. */
const SCAN_OVERLAP_MS = 15 * 60 * 1000;
const COMPLETED_STATUS_ID = 17;
const BATCH = 200;

function models() {
    return require('../../models');
}

/** Which legs moved between two fingerprints (pure). */
function changedLegs(oldFp, newFp) {
    const a = String(oldFp || '').split('|');
    const b = String(newFp || '').split('|');
    const legs = [];
    if (a.slice(0, 3).join('|') !== b.slice(0, 3).join('|')) legs.push('pickup');
    if (a.slice(3, 6).join('|') !== b.slice(3, 6).join('|')) legs.push('delivery');
    return legs;
}

/**
 * What to do for an order whose record says `stateFp` (pure).
 * @returns {null | {kind:'update'|'cancel', legs?:string[]}}
 */
function decideChange({ stateFp, stateKind, booking, now = new Date(), tz }) {
    if (!stateFp || stateKind === 'cancel') return null;
    const fp = cal.fingerprint(booking);
    if (fp === stateFp) return null;
    if (Number(booking.bookingStatusId) === COMPLETED_STATUS_ID) return null;
    const events = cal.bookingEvents(booking, { tz, audience: 'customer' });
    const lastEnd = events.reduce((m, e) => Math.max(m, e.end.getTime()), 0);
    if (fp === 'cancelled') {
        // Nothing left in the calendar to remove once both legs are over.
        return lastEnd > now.getTime() ? { kind: 'cancel' } : null;
    }
    if (stateFp === 'cancelled') return null; // re-opened orders are not re-announced
    const legs = changedLegs(stateFp, fp).filter((leg) => {
        const e = events.find((x) => x.leg === leg);
        return e && e.end.getTime() > now.getTime();
    });
    return legs.length ? { kind: 'update', legs } : null;
}

function legLine(e, tz) {
    const moment = require('moment-timezone');
    const s = moment(e.start).tz(tz);
    const en = moment(e.end).tz(tz);
    return `${e.leg === 'pickup' ? 'Pickup' : 'Delivery'} ${s.format('ddd D MMM, HH:mm')}–${en.format('HH:mm')}`;
}

/** Push text for a time change (pure). */
function changePushText(booking, legs, tz) {
    const ref = booking.orderTrackId || String(booking.id);
    const events = cal.bookingEvents(booking, { tz, audience: 'customer' }).filter((e) => legs.includes(e.leg));
    return {
        title: `New time for order #${ref}`,
        body: `${events.map((e) => legLine(e, tz)).join(' · ')}. Tap to update your calendar.`,
    };
}

/**
 * Record what a customer's calendar was just sent (or that the order was seen
 * for the first time). Upsert by bookingId.
 */
async function recordState(bookingId, fp, kind, deps = {}, { sequence = null } = {}) {
    const db = deps.models || models();
    const now = new Date();
    const seq = Number.isInteger(sequence) ? { lastSequence: sequence } : {};
    const [row, created] = await db.bookingCalendarState.findOrCreate({
        where: { bookingId: Number(bookingId) },
        defaults: { fingerprint: fp, lastKind: kind, lastSentAt: kind === 'seen' ? null : now, ...seq },
    });
    if (!created) {
        await row.update({ fingerprint: fp, lastKind: kind, lastSentAt: kind === 'seen' ? row.lastSentAt : now, ...seq });
    }
    return row;
}

/**
 * SEQUENCE for the next .ics of an order: the time now, but always above the
 * last one sent (two sent in the same second must still differ, or calendars
 * ignore the second). Remembered on the order's record when there is one.
 */
async function nextSequence(bookingId, deps = {}, now = new Date()) {
    const db = deps.models || models();
    const row = await db.bookingCalendarState.findOne({ where: { bookingId: Number(bookingId) } });
    const seq = Math.max(cal.sequenceAt(now), Number(row?.lastSequence || 0) + 1);
    if (row) await row.update({ lastSequence: seq });
    return seq;
}

/** Move the record from `fromFp` to `toFp` only if nobody else did (true = ours to send). */
async function claim(bookingId, fromFp, toFp, kind, deps = {}) {
    const db = deps.models || models();
    const [n] = await db.bookingCalendarState.update(
        { fingerprint: toFp, lastKind: kind, lastSentAt: new Date() },
        { where: { bookingId: Number(bookingId), fingerprint: fromFp } }
    );
    return n === 1;
}

async function announce(loaded, change, deps = {}) {
    const b = loaded.booking;
    const enqueue = deps.enqueueEmail || require('../email/emailOutbox').enqueueEmail;
    const fp = cal.fingerprint(b);
    if (b.customer?.email) {
        await enqueue(
            'calendarUpdate',
            // email: the outbox's recipient (it queues nothing without one)
            { email: b.customer.email, bookingId: b.id, kind: change.kind, legs: change.legs || [] },
            { dedupeKey: `calendar:${b.id}:${fp}` }
        );
    }
    if (change.kind === 'update' && b.customerId) {
        const send = deps.sendNotification || require('../../utils/notification').sendNotification;
        const { title, body } = changePushText(b, change.legs, loaded.tz);
        try {
            await send(b.customerId, title, body, {
                bookingId: String(b.id),
                type: 'BOOKING_TIME_CHANGED',
                eventType: 'booking_time_changed',
            });
        } catch (err) {
            console.warn(`[calendar] push failed booking=${b.id}:`, err?.message || err);
        }
    }
}

/**
 * Compare orders changed since `since` with what their customers' calendars
 * were sent, and announce the differences.
 * @returns {Promise<{checked:number, updates:number, cancels:number}>}
 */
async function scanChanges({ since, now = new Date() } = {}, deps = {}) {
    const db = deps.models || models();
    const out = { checked: 0, updates: 0, cancels: 0 };
    let lastId = 0;
    for (;;) {
        const rows = await db.booking.findAll({
            where: { updatedAt: { [Op.gte]: since }, id: { [Op.gt]: lastId } },
            attributes: cal.BOOKING_ATTRIBUTES,
            include: cal.bookingIncludes(db),
            order: [['id', 'ASC']],
            limit: BATCH,
        });
        if (!rows.length) break;
        lastId = Number(rows[rows.length - 1].id);
        const states = await db.bookingCalendarState.findAll({
            where: { bookingId: { [Op.in]: rows.map((r) => r.id) } },
        });
        const byId = new Map(states.map((s) => [Number(s.bookingId), s]));
        for (const b of rows) {
            const state = byId.get(Number(b.id));
            if (!state) continue; // the customer's calendar was never sent anything
            out.checked += 1;
            try {
                const tz = await (deps.timeZoneFor || cal.timeZoneFor)(b);
                const change = decideChange({
                    stateFp: state.fingerprint, stateKind: state.lastKind, booking: b, now, tz,
                });
                if (!change) continue;
                if (!(await claim(b.id, state.fingerprint, cal.fingerprint(b), change.kind, deps))) continue;
                await announce({ booking: b, tz }, change, deps);
                out[change.kind === 'cancel' ? 'cancels' : 'updates'] += 1;
            } catch (err) {
                console.warn(`[calendar] booking=${b.id} change check failed:`, err?.message || err);
            }
        }
        if (rows.length < BATCH) break;
    }
    return out;
}

/**
 * A recurring series made its next order: when the customer's calendar has the
 * previous order (they got its invite or added it from the app), send this one
 * as an invite too and record it, so its own changes are announced later.
 * @returns {Promise<boolean>} whether an invite was queued
 */
async function announceRecurringOrder(bookingId, previousBookingId, deps = {}) {
    const db = deps.models || models();
    if (!previousBookingId) return false;
    const prev = await db.bookingCalendarState.findOne({ where: { bookingId: Number(previousBookingId) } });
    if (!prev) return false;
    if (await db.bookingCalendarState.findOne({ where: { bookingId: Number(bookingId) } })) return false;
    const loaded = await cal.loadBookingCalendar(bookingId, {}, deps);
    if (!loaded || cal.isCancelled(loaded.booking) || !loaded.booking.customer?.email) return false;
    const fp = cal.fingerprint(loaded.booking);
    await recordState(bookingId, fp, 'confirmation', deps);
    const enqueue = deps.enqueueEmail || require('../email/emailOutbox').enqueueEmail;
    await enqueue(
        'calendarUpdate',
        { email: loaded.booking.customer.email, bookingId: Number(bookingId), kind: 'new', legs: [] },
        { dedupeKey: `calendar:${bookingId}:${fp}` }
    );
    return true;
}

let timer = null;
let lastScanAt = null;
let running = false;

function startCalendarChangeJob() {
    if (timer) return;
    const run = async () => {
        if (running) return;
        running = true;
        const started = new Date();
        try {
            const since = new Date((lastScanAt || started).getTime() - SCAN_OVERLAP_MS);
            const r = await scanChanges({ since, now: started });
            lastScanAt = started;
            if (r.updates || r.cancels) console.log('[calendar] announced', r);
        } catch (err) {
            console.error('[calendar] scan failed:', err?.message || err);
        } finally {
            running = false;
        }
    };
    setTimeout(run, 30 * 1000).unref?.();
    timer = setInterval(run, JOB_INTERVAL_MS);
    timer.unref?.();
}

module.exports = {
    JOB_INTERVAL_MS,
    changedLegs,
    decideChange,
    changePushText,
    recordState,
    nextSequence,
    claim,
    scanChanges,
    announceRecurringOrder,
    startCalendarChangeJob,
};
