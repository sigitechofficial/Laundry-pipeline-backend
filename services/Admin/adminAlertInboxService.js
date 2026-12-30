'use strict';

/**
 * The alerts under the panel's bell. Every alert is kept here first; the browser push is extra,
 * so nothing is lost when the browser does not show it.
 */
const { adminAlert, Sequelize } = require('../../models');
const { staffZonesOf } = require('./staffZoneService');

const { Op } = Sequelize;
const KEEP_DAYS = 60;
/** The same alert for the same order, still unread: the driver tapped the button again. */
const REPEAT_MINUTES = 10;
const LIST = 30;

let lastCleanup = 0;

const idOf = (value) => {
    const n = Number(value);
    return Number.isInteger(n) && n > 0 ? n : null;
};

async function cleanUp() {
    if (Date.now() - lastCleanup < 86400000) return;
    lastCleanup = Date.now();
    await adminAlert.destroy({ where: { createdAt: { [Op.lt]: new Date(Date.now() - KEEP_DAYS * 86400000) } } });
}

/**
 * Keep an alert for these admins. Staff limited to a zone get only that zone's orders.
 * @returns {Promise<Map<number, number>>} admin id → alert id
 */
async function keep(admins, { alertType, priority, title, body, bookingId, ticketId, zoneId }) {
    const out = new Map();
    if (!admins.length) return out;
    const zones = zoneId ? await staffZonesOf(admins) : new Map();
    const mine = admins.filter((a) => !zones.has(Number(a.id)) || zones.get(Number(a.id)).id === Number(zoneId));
    const row = {
        alertType,
        priority: String(priority || 'normal').slice(0, 10),
        title: String(title || 'Alert').slice(0, 150),
        body: body ? String(body).slice(0, 500) : null,
        bookingId: idOf(bookingId),
        ticketId: idOf(ticketId),
    };
    for (const admin of mine) {
        const again = row.bookingId
            ? await adminAlert.findOne({
                  where: {
                      adminUserId: admin.id,
                      alertType,
                      bookingId: row.bookingId,
                      body: row.body,
                      readAt: null,
                      createdAt: { [Op.gte]: new Date(Date.now() - REPEAT_MINUTES * 60000) },
                  },
                  attributes: ['id'],
              })
            : null;
        const kept = again || (await adminAlert.create({ ...row, adminUserId: admin.id }));
        out.set(Number(admin.id), kept.id);
    }
    cleanUp().catch((e) => console.error('[adminAlert] clean-up failed:', e.message));
    return out;
}

async function list(adminUserId) {
    const [alerts, unread] = await Promise.all([
        adminAlert.findAll({
            where: { adminUserId },
            attributes: ['id', 'alertType', 'priority', 'title', 'body', 'bookingId', 'ticketId', 'readAt', 'createdAt'],
            order: [['id', 'DESC']],
            limit: LIST,
        }),
        adminAlert.count({ where: { adminUserId, readAt: null } }),
    ]);
    return { alerts, unread };
}

/** Mark one alert read, or without an id all of them. Only the admin's own. */
async function markRead(adminUserId, id = null) {
    const where = { adminUserId, readAt: null };
    if (id != null) where.id = idOf(id) || 0;
    await adminAlert.update({ readAt: new Date() }, { where });
    return list(adminUserId);
}

module.exports = { keep, list, markRead };
