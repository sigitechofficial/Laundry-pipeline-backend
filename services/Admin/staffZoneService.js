'use strict';

/**
 * Which zone an admin-panel staff member is limited to.
 *   Zone Admin (system role 7)  zones.zoneAdminId (one per zone)
 *   custom roles, scope "zone"  users.adminZoneId (several may share a zone)
 */

const { users, zone, addressDb } = require('../../models');
const { parseZoneId } = require('../../utils/adminZoneScope');

/** @returns {Promise<{ id: number, name: string }|null>} */
async function staffZoneOf(userId) {
    const row = await users.findByPk(userId, { attributes: ['id', 'adminZoneId'] });
    const own = parseZoneId(row?.adminZoneId);
    const found = own
        ? await zone.findOne({ where: { id: own }, attributes: ['id', 'name'] })
        : await zone.findOne({ where: { zoneAdminId: userId }, attributes: ['id', 'name'] });
    return found ? { id: Number(found.id), name: found.name } : null;
}

/** userId → zone, for the staff list. */
async function staffZonesOf(rows) {
    const out = new Map();
    if (!rows.length) return out;
    const ownIds = [...new Set(rows.map((r) => parseZoneId(r.adminZoneId)).filter(Boolean))];
    const [own, headed] = await Promise.all([
        ownIds.length ? zone.findAll({ where: { id: ownIds }, attributes: ['id', 'name'] }) : [],
        zone.findAll({ where: { zoneAdminId: rows.map((r) => r.id) }, attributes: ['id', 'name', 'zoneAdminId'] }),
    ]);
    for (const z of headed) out.set(Number(z.zoneAdminId), { id: Number(z.id), name: z.name });
    const byId = new Map(own.map((z) => [Number(z.id), { id: Number(z.id), name: z.name }]));
    for (const r of rows) {
        const z = byId.get(parseZoneId(r.adminZoneId));
        if (z) out.set(Number(r.id), z);
    }
    return out;
}

/** User ids of the shop owners in a zone; null = every zone (no filter). */
async function shopOwnerIdsInZone(zoneId) {
    const id = parseZoneId(zoneId);
    if (!id) return null;
    const rows = await addressDb.findAll({
        where: { addressType: 'LaundaryShopAddress', zoneId: id },
        attributes: ['userId'],
        raw: true,
    });
    return [...new Set(rows.map((r) => Number(r.userId)).filter(Boolean))];
}

module.exports = { staffZoneOf, staffZonesOf, shopOwnerIdsInZone };
