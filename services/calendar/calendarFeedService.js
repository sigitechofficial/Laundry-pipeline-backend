'use strict';

/**
 * Calendar subscription feeds for shops: a private link a shop user adds once to
 * Google / Apple / Outlook calendar, which then keeps refreshing on its own.
 *
 * - Owners and managers see every pickup and delivery of their shop.
 * - Drivers (and any other staff) see only the pickups / deliveries assigned to them.
 *
 * Who sees what is worked out each time the feed is read, so a role change or a
 * reassignment shows up on the next refresh, and a removed or blocked account's
 * feed stops. The link is a long random token (no login in calendar apps); the
 * user can reset it, which stops the old one. No customer phone numbers or
 * emails are put in the feed: first name, address, services and instructions.
 */

const crypto = require('crypto');
const { Op } = require('sequelize');
const cal = require('./bookingCalendarService');

const PAST_DAYS = 14;
const FUTURE_DAYS = 90;
const MAX_ORDERS = 1000;
const CACHE_MS = 60 * 1000;

function models() {
    return require('../../models');
}

function newToken() {
    return crypto.randomBytes(24).toString('base64url'); // 32 chars
}

function apiBaseUrl() {
    const fromEnv = String(process.env.PUBLIC_BASE_URL || '').trim();
    if (fromEnv) return fromEnv.replace(/\/$/, '');
    if (process.env.NODE_ENV === 'production') return 'https://prodlaundry.sigisolutions.net';
    return 'https://stagelaundry.sigisolutions.net';
}

/** The links to show for a token (pure). */
function feedLinks(token, base = apiBaseUrl()) {
    const url = `${base}/calendar/feed/${token}.ics`;
    const webcal = url.replace(/^https?:\/\//, 'webcal://');
    return {
        url,
        webcalUrl: webcal,
        googleUrl: `https://calendar.google.com/calendar/r?cid=${encodeURIComponent(webcal)}`,
        outlookUrl: `https://outlook.live.com/calendar/0/addfromweb?url=${encodeURIComponent(url)}&name=${encodeURIComponent('Just Dry Cleans jobs')}`,
    };
}

/** 'shop' (every job of the shop) or 'mine' (jobs assigned to this user) (pure). */
function feedScope(user) {
    const ctx = require('../../utils/shopAgentContext');
    if (ctx.isShopOwner(user) || ctx.isShopManager(user)) return 'shop';
    return 'mine';
}

async function activeToken(userId, db) {
    return db.calendarFeedToken.findOne({
        where: { userId: Number(userId), revokedAt: null },
        order: [['id', 'DESC']],
    });
}

/** This user's link, made on first use. */
async function getOrCreateFeed(user, deps = {}) {
    const db = deps.models || models();
    let row = await activeToken(user.id, db);
    if (!row) row = await db.calendarFeedToken.create({ userId: Number(user.id), token: newToken() });
    return {
        scope: feedScope(user),
        ...feedLinks(row.token, deps.baseUrl),
        createdAt: row.createdAt,
        lastUsedAt: row.lastUsedAt || null,
    };
}

/** Stop the old link and make a new one. */
async function resetFeed(user, deps = {}) {
    const db = deps.models || models();
    await db.calendarFeedToken.update(
        { revokedAt: new Date() },
        { where: { userId: Number(user.id), revokedAt: null } }
    );
    cache.clear();
    return getOrCreateFeed(user, deps);
}

/** Booking filter for a feed (pure). */
function feedWhere({ scope, userId, shopAddressIds, now = new Date() }) {
    const from = new Date(now.getTime() - PAST_DAYS * 86400000);
    const to = new Date(now.getTime() + FUTURE_DAYS * 86400000);
    const where = {
        laundryShopId: { [Op.in]: shopAddressIds },
        bookingStatusId: { [Op.notIn]: cal.CANCELLED_STATUS_IDS },
        [Op.and]: [
            { [Op.or]: [{ collectionDate: { [Op.gte]: from } }, { deliveryDate: { [Op.gte]: from } }] },
            { collectionDate: { [Op.lte]: to } },
        ],
    };
    if (scope === 'mine') {
        where[Op.and].push({ [Op.or]: [{ driverId: Number(userId) }, { deliveryDriverId: Number(userId) }] });
    }
    return where;
}

/** Events of one order for a feed reader (pure). */
function feedEventsFor(b, { scope, userId, tz, services }) {
    const legs = scope === 'shop'
        ? [null]
        : [
            Number(b.driverId) === Number(userId) ? 'pickup' : null,
            Number(b.deliveryDriverId) === Number(userId) ? 'delivery' : null,
        ].filter(Boolean);
    const out = [];
    for (const only of legs) {
        out.push(...cal.bookingEvents(b, { tz, services, audience: 'shop', only, alarmMinutes: 30 }));
    }
    return out;
}

const cache = new Map();

/**
 * The .ics text for a feed token, or null when the link is unknown, reset, or
 * its account can no longer see shop jobs.
 */
/**
 * The jobs a shop user's calendar shows, worked out now (role, assignments):
 * owners and managers every leg of the shop, drivers their own. Null when the
 * account can no longer see shop jobs (removed, or not shop staff).
 * @returns {Promise<null | {scope:string, name:string, events:object[]}>}
 */
async function feedEventsForUser(userId, deps = {}) {
    const db = deps.models || models();
    const now = deps.now || new Date();
    const user = await db.users.findByPk(userId, {
        attributes: ['id', 'firstName', 'classifiedAsId', 'roleId', 'employeeOff', 'status'],
    });
    const ctx = require('../../utils/shopAgentContext');
    if (!user || Number(user.classifiedAsId) === 2) return null;
    const ownerId = ctx.resolveShopAgentId(user);
    const scope = feedScope(user);

    const shops = await db.addressDb.findAll({ where: { userId: ownerId }, attributes: ['id'] });
    const shopAddressIds = shops.map((s) => Number(s.id));
    let rows = [];
    if (shopAddressIds.length) {
        rows = await db.booking.findAll({
            where: feedWhere({ scope, userId: user.id, shopAddressIds, now }),
            attributes: cal.BOOKING_ATTRIBUTES,
            include: cal.bookingIncludes(db),
            order: [['collectionDate', 'ASC'], ['id', 'ASC']],
            limit: MAX_ORDERS,
        });
    }
    const services = await (deps.servicesFor || cal.servicesFor)(rows.map((r) => r.id));
    const names = await (deps.shopNames || cal.shopNames)(shopAddressIds.slice(0, 1), db);
    const shopName = names.get(shopAddressIds[0]) || null;

    const events = [];
    for (const b of rows) {
        try {
            const tz = await (deps.timeZoneFor || cal.timeZoneFor)(b);
            for (const e of feedEventsFor(b, { scope, userId: user.id, tz, services: services.get(Number(b.id)) || [] })) {
                events.push({ ...e, bookingId: Number(b.id) });
            }
        } catch (err) {
            console.warn(`[calendarFeed] booking=${b.id} skipped:`, err?.message || err);
        }
    }
    const name = scope === 'shop'
        ? `${shopName || cal.BRAND} jobs`
        : `My ${cal.BRAND} jobs`;
    return { scope, name, events };
}

/**
 * The .ics text for a feed token, or null when the link is unknown, reset, or
 * its account can no longer see shop jobs.
 */
async function feedIcs(token, deps = {}) {
    const db = deps.models || models();
    const now = deps.now || new Date();
    const hit = cache.get(token);
    if (hit && now.getTime() - hit.at < CACHE_MS) return hit.ics;

    const row = await db.calendarFeedToken.findOne({ where: { token: String(token), revokedAt: null } });
    if (!row) return null;
    const feed = await feedEventsForUser(row.userId, { ...deps, now });
    if (!feed) return null;
    const { buildIcs } = require('../../utils/icsCalendar');
    const ics = buildIcs(feed.events, { method: 'PUBLISH', name: feed.name, sequence: cal.sequenceAt(now), now });

    row.update({ lastUsedAt: now }).catch(() => {});
    cache.set(token, { at: now.getTime(), ics });
    if (cache.size > 500) cache.delete(cache.keys().next().value);
    return ics;
}

/**
 * The same jobs as JSON for the shop app, which writes them into the phone's
 * own calendar and keeps them right (GET /agent/calendar-feed/events).
 * Each event: uid (stable per order and leg), times as ISO instants, and a
 * version that changes whenever anything shown about it changes.
 */
async function feedEventsJson(userId, deps = {}) {
    const feed = await feedEventsForUser(userId, deps);
    if (!feed) return null;
    const crypto = require('crypto');
    return {
        scope: feed.scope,
        calendarName: feed.name,
        events: feed.events.map((e) => {
            const out = {
                uid: e.uid,
                bookingId: e.bookingId,
                leg: e.leg,
                title: e.summary,
                description: e.description,
                location: e.location,
                start: e.start.toISOString(),
                end: e.end.toISOString(),
                alarmMinutes: e.alarmMinutes,
            };
            out.version = crypto.createHash('sha1').update(JSON.stringify(out)).digest('hex').slice(0, 16);
            return out;
        }),
    };
}

module.exports = {
    feedLinks,
    feedScope,
    feedWhere,
    feedEventsFor,
    getOrCreateFeed,
    resetFeed,
    feedIcs,
    feedEventsForUser,
    feedEventsJson,
    _cache: cache,
};
