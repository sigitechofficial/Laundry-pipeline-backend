'use strict';

/**
 * Zone staff open records by id (an order, a customer, a shop, a driver), so a
 * list limited to their zone is not enough: the record itself must be in it.
 * Runs once on the admin router, after enforceAdminZoneScope. Everyone who is
 * not limited to a zone (req.scopedZoneId unset) passes straight through.
 */

const { sequelize } = require('../models');
const { getAdminRoutePath, resolveAdminFeatureKey, ADMIN_FEATURE_KEYS } = require('../utils/adminRoutePermissions');
const { parseZoneId } = require('../utils/adminZoneScope');

/** Path → what its id is. First match wins. */
const ID_PATHS = [
    [/^\/(?:bookings|orderPromotions|invoiceCreation|serviceDetailWithBookingSelection|printLabelData|onHoldCandidates|live-tracking|payment-failures|missedPickupRefunds|shopReviews\/by-booking)\/(\d+)(?:\/|$)/, 'order'],
    [/^\/(?:orders|getOrderForEdit|editOrder|deleteOrder)\/(\d+)(?:\/|$)/, 'order'],
    [/^\/outstandingFees\/(\d+)\//, 'fee'],
    [/^\/onHoldLine\/(\d+)$/, 'hold'],
    [/^\/(?:customers|specificCustomerDetails|updateCustomer|deleteCustomer|customerCredit|outstandingFees\/customer|supportTickets\/customers|referrals\/customer)\/(\d+)(?:\/|$)/, 'customer'],
    [/^\/shops\/business\/(\d+)(?:\/|$)/, 'shop'],
    [/^\/(?:shops|singleShopData|updateLaundryShop|deleteShop|getShopEmployees)\/(\d+)(?:\/|$)/, 'shop'],
    [/^\/(?:agents|shopAssignmentPolicy|shopLiveOps|getAllAgentEmployees|addAgentBusinessInfo|addAgentServices|updateAgentWorkingHours|getAgentCompleteInfo|addAgentAddress|editAgentAddress|getAgentAddress|getShopAddress)\/(\d+)(?:\/|$)/, 'shopOwner'],
    [/^\/(?:shopEmployees|deleteAgentEmployee|specificdriverDetail|driverCapabilities|updateDriver|deleteDriver|driverStatusChange)\/(\d+)(?:\/|$)/, 'shopStaff'],
    [/^\/driverHours\/(\d+)(?:\/|$)/, 'driver'],
    [/^\/(?:getAdminEmployeeDetail|deleteAdminEmployee)\/(\d+)(?:\/|$)/, 'adminStaff'],
    [/^\/(?:zones|getZoneById|updateZone|editZoneByPostcodes)\/(\d+)(?:\/|$)/, 'zone'],
];

/** Routes whose record id travels in the body. */
const BODY_IDS = [
    [/^\/(?:updateInvoice|onHoldAdd|onHoldWithdraw)$/, 'bookingId', 'order'],
    [/^\/(?:supportTickets|customerShopExclusions)$/, 'customerId', 'customer'],
    [/^\/(?:updateAgentEmployee|updateAgentEmployeeStatus)$/, 'employeeId', 'shopStaff'],
    [/^\/(?:updateEmployee|updateEmployeeStatus|updateAdminEmployee)$/, 'employeeId', 'adminStaff'],
    [/^\/addAgentEmployee$/, 'shopBusinessId', 'shop'],
];

/** The list of zones itself is not one zone's to change. */
const ZONE_LIST_CHANGES = /^\/(?:addZone|addZoneByPostcodes|delete-zone)$/;

const NOT_FOUND = {
    order: 'Order not found in your zone',
    hold: 'Order not found in your zone',
    fee: 'Fee not found in your zone',
    customer: 'Customer not found in your zone',
    shop: 'Shop not found in your zone',
    shopOwner: 'Shop not found in your zone',
    shopStaff: 'Staff member not found in your zone',
    driver: 'Driver not found in your zone',
    adminStaff: 'Staff member not found in your zone',
    zone: 'You can only open your own zone',
};

const one = async (sql, replacements) => {
    const [rows] = await sequelize.query(sql, { replacements });
    return rows?.[0] || null;
};

const SHOP_ADDRESS = "addressType = 'LaundaryShopAddress' AND deletedAt IS NULL";

/** Zone of a shop from its owner; undefined while the shop has no address yet. */
async function ownerZone(ownerId) {
    const row = await one(`SELECT zoneId FROM addressDbs WHERE userId = :ownerId AND ${SHOP_ADDRESS} ORDER BY id LIMIT 1`, { ownerId });
    return row ? parseZoneId(row.zoneId) : undefined;
}

/** kind → is this id in the zone? */
const CHECKS = {
    async order(id, zoneId) {
        const row = await one('SELECT zoneId FROM bookings WHERE id = :id', { id });
        return parseZoneId(row?.zoneId) === zoneId;
    },
    async hold(id, zoneId) {
        const row = await one('SELECT b.zoneId FROM OnHoldConfirmations h JOIN bookings b ON b.id = h.bookingId WHERE h.id = :id', { id });
        return parseZoneId(row?.zoneId) === zoneId;
    },
    async fee(id, zoneId) {
        const row = await one('SELECT zoneId FROM customer_outstanding_fees WHERE id = :id', { id });
        return parseZoneId(row?.zoneId) === zoneId;
    },
    async customer(id, zoneId) {
        // Same rule as the customer list: an order or a saved address in the zone.
        const row = await one(
            `SELECT 1 AS ok FROM bookings WHERE customerId = :id AND zoneId = :zoneId AND deletedAt IS NULL
             UNION ALL SELECT 1 FROM addressDbs WHERE userId = :id AND zoneId = :zoneId AND deletedAt IS NULL LIMIT 1`,
            { id, zoneId }
        );
        return Boolean(row);
    },
    async shop(id, zoneId) {
        // Shop pages accept a business id, an owner id or an address id, tried in this order.
        const row = await one(
            `SELECT agentId FROM bussinessInformations WHERE id = :id OR agentId = :id OR shopAddressId = :id
             ORDER BY (id = :id) DESC, (agentId = :id) DESC LIMIT 1`,
            { id }
        );
        return row ? (await ownerZone(row.agentId)) === zoneId : false;
    },
    async shopOwner(id, zoneId) {
        const z = await ownerZone(id);
        // A shop being registered has no address yet; any zone's staff may finish it.
        return z === undefined || z === zoneId;
    },
    async shopStaff(id, zoneId) {
        const row = await one('SELECT employeeOff FROM users WHERE id = :id AND classifiedAsId = 1', { id });
        return row?.employeeOff ? (await ownerZone(row.employeeOff)) === zoneId : false;
    },
    async driver(id, zoneId) {
        // A shop's staff, or the shop's owner driving themselves.
        const row = await one('SELECT employeeOff FROM users WHERE id = :id', { id });
        return row ? (await ownerZone(row.employeeOff || id)) === zoneId : false;
    },
    async adminStaff(id, zoneId) {
        const row = await one(
            `SELECT COALESCE(u.adminZoneId, (SELECT z.id FROM zones z WHERE z.zoneAdminId = u.id LIMIT 1)) AS zoneId
             FROM users u JOIN roles r ON r.id = u.roleId
             WHERE u.id = :id AND u.classifiedAsId = 2 AND r.scope = 'zone'`,
            { id }
        );
        return parseZoneId(row?.zoneId) === zoneId;
    },
    async zone(id, zoneId) {
        return Number(id) === zoneId;
    },
};

/** Every record the request names: [{ kind, id }]. */
function recordsOf(path, body) {
    const out = [];
    const hit = ID_PATHS.find(([re]) => re.test(path));
    if (hit) out.push({ kind: hit[1], id: Number(path.match(hit[0])[1]) });
    for (const [re, key, kind] of BODY_IDS) {
        const id = Number(body?.[key]);
        if (re.test(path) && Number.isInteger(id) && id > 0) out.push({ kind, id });
    }
    return out;
}

function createRequireRecordInZone(checks = CHECKS) {
    return async function requireRecordInZone(req, res, next) {
        const zoneId = parseZoneId(req.scopedZoneId);
        if (!zoneId) return next();
        const path = getAdminRoutePath(req);
        const deny = (status, error) => res.status(status).json({ status: '0', message: error, data: {}, error });

        // Roles are shared by every zone, and changing one could lift the zone limit itself.
        if (req.method !== 'GET' && resolveAdminFeatureKey(path) === ADMIN_FEATURE_KEYS.ROLE_AND_PERMISSION) {
            return deny(403, 'Only staff who work in all zones can change roles');
        }
        if (ZONE_LIST_CHANGES.test(path)) return deny(403, 'Only staff who work in all zones can add or delete zones');
        try {
            for (const { kind, id } of recordsOf(path, req.body)) {
                // eslint-disable-next-line no-await-in-loop
                if (!(await checks[kind](id, zoneId))) return deny(404, NOT_FOUND[kind]);
            }
            return next();
        } catch (err) {
            console.error('requireRecordInZone error:', err.message);
            return deny(403, 'Zone check failed. Please try again.');
        }
    };
}

const requireRecordInZone = createRequireRecordInZone();
requireRecordInZone.create = createRequireRecordInZone;
requireRecordInZone.recordsOf = recordsOf;

module.exports = requireRecordInZone;
