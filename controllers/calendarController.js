'use strict';

const ResponseHelper = require('../utils/responseHelper');
const { NotFoundError } = require('../middlewares/universalErrorHandler');
const cal = require('../services/calendar/bookingCalendarService');
const feeds = require('../services/calendar/calendarFeedService');
const changes = require('../services/calendar/calendarChangeService');

/**
 * Customer: GET /customer/bookings/:bookingId/calendar
 * The order's pickup and delivery for the app's "Add to calendar". Reading it
 * also records the times, so a later change is announced with a push.
 */
exports.customerBookingCalendar = async (req, res) => {
    const loaded = await cal.loadBookingCalendar(req.params.bookingId, { customerId: req.user.id });
    if (!loaded) throw new NotFoundError('Booking not found');
    const data = cal.customerCalendarJson(loaded);
    if (!data.cancelled && data.events.some((e) => !e.past)) {
        const db = require('../models');
        const has = await db.bookingCalendarState.findOne({ where: { bookingId: loaded.booking.id } });
        if (!has) await changes.recordState(loaded.booking.id, cal.fingerprint(loaded.booking), 'seen');
    }
    return ResponseHelper.success(res, 'Calendar events', data);
};

/** Shop app: GET /agent/calendar-feed — this user's private subscription link. */
exports.agentFeed = async (req, res) => {
    const data = await feeds.getOrCreateFeed(await feedUser(req));
    return ResponseHelper.success(res, 'Calendar link', data);
};

/** Shop app: POST /agent/calendar-feed/reset — stop the old link, make a new one. */
exports.agentResetFeed = async (req, res) => {
    const data = await feeds.resetFeed(await feedUser(req));
    return ResponseHelper.success(res, 'New calendar link made. The old link no longer works.', data);
};

/**
 * Shop app: GET /agent/calendar-feed/events — this user's jobs as JSON, for
 * "Keep my jobs in this phone's calendar".
 */
exports.agentFeedEvents = async (req, res) => {
    const data = await feeds.feedEventsJson(req.user.id);
    if (!data) throw new NotFoundError('No shop jobs for this account');
    return ResponseHelper.success(res, 'Calendar jobs', data);
};

/** Public: GET /calendar/feed/:token.ics — what calendar apps subscribe to. */
exports.publicFeed = async (req, res) => {
    const token = String(req.params.token || '').replace(/\.ics$/i, '');
    const ics = /^[A-Za-z0-9_-]{20,64}$/.test(token) ? await feeds.feedIcs(token) : null;
    if (!ics) return res.status(404).type('text/plain').send('Calendar not found');
    res.set({
        'Content-Type': 'text/calendar; charset=utf-8',
        'Content-Disposition': 'inline; filename="just-dry-cleans-jobs.ics"',
        'Cache-Control': 'private, max-age=300',
        'X-Robots-Tag': 'noindex',
    });
    return res.status(200).send(ics);
};

/** The caller with the fields that decide what the feed shows. */
async function feedUser(req) {
    const db = require('../models');
    const u = await db.users.findByPk(req.user.id, {
        attributes: ['id', 'classifiedAsId', 'roleId', 'employeeOff'],
    });
    if (!u) throw new NotFoundError('User not found');
    return u;
}
