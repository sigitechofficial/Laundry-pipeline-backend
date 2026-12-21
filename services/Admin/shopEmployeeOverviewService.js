'use strict';

/**
 * Admin → Shop Employees → one employee's full page.
 * Profile, shop, vehicle, what they may do, live jobs, finished legs,
 * pickup/delivery attempts, assignment changes, status updates and tickets.
 */

const { QueryTypes } = require('sequelize');
const models = require('../../models');
const { NotFoundError, ValidationError } = require('../../middlewares/universalErrorHandler');
const { CLASSIFIED_AS, SYSTEM_ROLES } = require('../../constants/systemRoles');
const { PENDING_EXCLUDED_SQL } = require('../../constants/bookingStatusIds');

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

function presentOrder(row) {
    return {
        bookingId: row.id,
        orderTrackId: row.orderTrackId,
        statusId: row.bookingStatusId,
        status: row.statusTitle || null,
        customerName: fullName(row.customerFirstName, row.customerLastName, null),
        postcode: row.postcode || null,
        collectionDate: row.collectionDate || null,
        collectionTimeFrom: row.collectionTimeFrom || null,
        collectionTimeTo: row.collectionTimeTo || null,
        deliveryDate: row.deliveryDate || null,
        deliveryTimeFrom: row.deliveryTimeFrom || null,
        deliveryTimeTo: row.deliveryTimeTo || null,
        orderAmount: row.orderAmount != null ? toNumber(row.orderAmount) : null,
        paymentType: row.paymentType || null,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
    };
}

const ORDER_COLUMNS = `
    b.id, b.orderTrackId, b.bookingStatusId, bs.title AS statusTitle,
    b.driverId, b.deliveryDriverId,
    b.pickupCompletedByUserId, b.pickupCompletedAt,
    b.deliveryCompletedByUserId, b.deliveryCompletedAt,
    b.collectionDate, b.collectionTimeFrom, b.collectionTimeTo,
    b.deliveryDate, b.deliveryTimeFrom, b.deliveryTimeTo,
    b.orderAmount, b.paymentType, b.createdAt, b.updatedAt,
    c.firstName AS customerFirstName, c.lastName AS customerLastName,
    pa.postalcode AS postcode`;

const ORDER_JOINS = `
    LEFT JOIN bookingStatuses bs ON bs.id = b.bookingStatusId
    LEFT JOIN users c ON c.id = b.customerId
    LEFT JOIN addressDbs pa ON pa.id = b.pickupAddresId`;

class ShopEmployeeOverviewService {
    constructor(deps = {}) {
        this.models = deps.models || models;
    }

    _query(sql, replacements) {
        return this.models.sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
    }

    async getOverview(employeeIdRaw) {
        const employeeId = Number(employeeIdRaw);
        if (!Number.isInteger(employeeId) || employeeId <= 0) {
            throw new ValidationError('Invalid employee id');
        }

        const [emp] = await this._query(
            `SELECT u.id, u.firstName, u.lastName, u.email, u.phoneNum, u.countryCode, u.image,
                    u.status, u.roleId, u.driverType, u.employeeOff, u.createdAt, u.updatedAt,
                    r.name AS roleName
               FROM users u
               LEFT JOIN roles r ON r.id = u.roleId
              WHERE u.id = :employeeId AND u.classifiedAsId = :classified AND u.deletedAt IS NULL
              LIMIT 1`,
            { employeeId, classified: CLASSIFIED_AS.LAUNDRY_SHOP_EMPLOYEE }
        );
        if (!emp) throw new NotFoundError('Shop employee not found');

        const isManager = Number(emp.roleId) === SYSTEM_ROLES.LAUNDRY_SHOP_MANAGER;
        const ownerId = emp.employeeOff ? Number(emp.employeeOff) : null;

        const [shopRow] = ownerId
            ? await this._query(
                `SELECT bi.id, bi.shopName, bi.agentId, bi.shopAddressId,
                        o.firstName AS ownerFirstName, o.lastName AS ownerLastName,
                        o.email AS ownerEmail, o.phoneNum AS ownerPhone, o.countryCode AS ownerCountryCode,
                        a.streetAddress, a.district, a.postalcode
                   FROM bussinessInformations bi
                   LEFT JOIN users o ON o.id = bi.agentId
                   LEFT JOIN addressDbs a ON a.id = bi.shopAddressId
                  WHERE bi.agentId = :ownerId AND bi.deletedAt IS NULL
                  ORDER BY bi.id ASC LIMIT 1`,
                { ownerId }
            )
            : [];
        const shopAddressId = shopRow?.shopAddressId ? Number(shopRow.shopAddressId) : null;

        const [vehicle] = await this._query(
            `SELECT d.vehicleName, d.vehicleModel, d.vehicleYear, d.vehicleColour,
                    d.licExpiryDate, d.approvedByAdmin, vt.title AS vehicleType
               FROM driverDetails d
               LEFT JOIN vehicleTypes vt ON vt.id = d.vehicleTypeId
              WHERE d.userId = :employeeId
              ORDER BY d.id DESC LIMIT 1`,
            { employeeId }
        );

        const finishedSql = FINISHED_STATUS_IDS.join(', ');

        const [activeRows, doneRows, attempts, assignments, statusUpdates, tickets, shopPendingRows, legCounts] =
            await Promise.all([
                this._query(
                    `SELECT ${ORDER_COLUMNS}
                       FROM bookings b ${ORDER_JOINS}
                      WHERE b.deletedAt IS NULL
                        AND (b.driverId = :employeeId OR b.deliveryDriverId = :employeeId)
                        AND b.bookingStatusId NOT IN (${finishedSql})
                      ORDER BY COALESCE(b.collectionDate, b.deliveryDate) ASC, b.id ASC
                      LIMIT 300`,
                    { employeeId }
                ),
                this._query(
                    `SELECT ${ORDER_COLUMNS}
                       FROM bookings b ${ORDER_JOINS}
                      WHERE b.deletedAt IS NULL
                        AND (b.pickupCompletedByUserId = :employeeId
                             OR b.deliveryCompletedByUserId = :employeeId
                             OR (b.bookingStatusId > ${LAST_PICKUP_LEG_STATUS} AND b.bookingStatusId <> 19
                                 AND b.driverId = :employeeId AND b.pickupCompletedByUserId IS NULL)
                             OR (b.bookingStatusId IN (16, 17) AND b.deliveryDriverId = :employeeId
                                 AND b.deliveryCompletedByUserId IS NULL))
                      ORDER BY GREATEST(COALESCE(b.deliveryCompletedAt, b.pickupCompletedAt, b.updatedAt),
                                        COALESCE(b.pickupCompletedAt, b.updatedAt)) DESC
                      LIMIT ${LIST_LIMIT}`,
                    { employeeId }
                ),
                this._query(
                    `SELECT at.id, at.bookingId, b.orderTrackId, at.attemptType, at.attemptNumber, at.status,
                            at.arrivedAt, at.completedAt, at.failedAt, at.driverLateMinutes,
                            at.failureReason, at.failureReasonNote, fr.label AS failureLabel,
                            at.feeAmount, at.feeWaived, at.createdAt
                       FROM booking_attempts at
                       LEFT JOIN bookings b ON b.id = at.bookingId
                       LEFT JOIN attempt_fail_reasons fr ON fr.id = at.failureReasonId
                      WHERE at.driverId = :employeeId
                      ORDER BY at.createdAt DESC
                      LIMIT ${LIST_LIMIT}`,
                    { employeeId }
                ),
                this._query(
                    `SELECT e.id, e.bookingId, b.orderTrackId, e.assignmentType, e.action, e.source,
                            e.fromUserId, e.toUserId, e.actedByUserId, e.reasonText, e.note, e.createdAt,
                            fu.firstName AS fromFirst, fu.lastName AS fromLast,
                            tu.firstName AS toFirst, tu.lastName AS toLast,
                            au.firstName AS actorFirst, au.lastName AS actorLast,
                            rr.label AS reasonLabel
                       FROM bookingAssignmentEvents e
                       LEFT JOIN bookings b ON b.id = e.bookingId
                       LEFT JOIN users fu ON fu.id = e.fromUserId
                       LEFT JOIN users tu ON tu.id = e.toUserId
                       LEFT JOIN users au ON au.id = e.actedByUserId
                       LEFT JOIN staffUnassignReasons rr ON rr.id = e.reasonId
                      WHERE e.fromUserId = :employeeId OR e.toUserId = :employeeId OR e.actedByUserId = :employeeId
                      ORDER BY e.createdAt DESC
                      LIMIT ${LIST_LIMIT}`,
                    { employeeId }
                ),
                this._query(
                    `SELECT h.id, h.bookingId, b.orderTrackId, h.bookingStatusId, bs.title AS statusTitle, h.createdAt
                       FROM bookingHistories h
                       LEFT JOIN bookings b ON b.id = h.bookingId
                       LEFT JOIN bookingStatuses bs ON bs.id = h.bookingStatusId
                      WHERE h.actorUserId = :employeeId
                      ORDER BY h.createdAt DESC
                      LIMIT ${LIST_LIMIT}`,
                    { employeeId }
                ),
                this._query(
                    `SELECT t.id, t.ticketNumber, t.subject, t.status, t.priority, t.categoryCode,
                            t.bookingId, t.orderTrackId, t.createdAt, t.lastMessageAt, t.resolvedAt
                       FROM support_tickets t
                      WHERE t.raisedByUserId = :employeeId
                      ORDER BY t.createdAt DESC
                      LIMIT ${LIST_LIMIT}`,
                    { employeeId }
                ),
                isManager && shopAddressId
                    ? this._query(
                        `SELECT ${ORDER_COLUMNS}
                           FROM bookings b ${ORDER_JOINS}
                          WHERE b.deletedAt IS NULL
                            AND b.laundryShopId = :shopAddressId
                            AND b.bookingStatusId NOT IN (${PENDING_EXCLUDED_SQL})
                          ORDER BY COALESCE(b.collectionDate, b.deliveryDate) ASC, b.id ASC
                          LIMIT 300`,
                        { shopAddressId }
                    )
                    : Promise.resolve([]),
                this._query(
                    `SELECT
                        SUM(CASE WHEN b.pickupCompletedByUserId = :employeeId
                                   OR (b.pickupCompletedByUserId IS NULL AND b.driverId = :employeeId
                                       AND b.bookingStatusId > ${LAST_PICKUP_LEG_STATUS} AND b.bookingStatusId <> 19)
                                 THEN 1 ELSE 0 END) AS pickupsDone,
                        SUM(CASE WHEN b.deliveryCompletedByUserId = :employeeId
                                   OR (b.deliveryCompletedByUserId IS NULL AND b.deliveryDriverId = :employeeId
                                       AND b.bookingStatusId IN (16, 17))
                                 THEN 1 ELSE 0 END) AS deliveriesDone,
                        SUM(CASE WHEN b.pickupCompletedByUserId = :employeeId
                                  AND b.pickupCompletedAt >= DATE_SUB(NOW(), INTERVAL 30 DAY)
                                 THEN 1 ELSE 0 END) AS pickups30,
                        SUM(CASE WHEN b.deliveryCompletedByUserId = :employeeId
                                  AND b.deliveryCompletedAt >= DATE_SUB(NOW(), INTERVAL 30 DAY)
                                 THEN 1 ELSE 0 END) AS deliveries30
                       FROM bookings b
                      WHERE b.deletedAt IS NULL
                        AND (b.driverId = :employeeId OR b.deliveryDriverId = :employeeId
                             OR b.pickupCompletedByUserId = :employeeId OR b.deliveryCompletedByUserId = :employeeId)`,
                    { employeeId }
                ),
            ]);

        const activeJobs = activeRows
            .map((row) => ({ ...presentOrder(row), legs: pendingLegs(row, employeeId) }))
            .filter((row) => row.legs.length > 0);

        const completedLegs = doneRows.map((row) => {
            const legs = doneLegs(row, employeeId);
            return {
                ...presentOrder(row),
                legs: legs.map((l) => l.leg),
                completedAt: latestDate(...legs.map((l) => l.at)) || row.updatedAt,
            };
        }).filter((row) => row.legs.length > 0);

        const attemptRows = attempts.map((a) => ({
            id: a.id,
            bookingId: a.bookingId,
            orderTrackId: a.orderTrackId,
            leg: a.attemptType,
            attemptNumber: a.attemptNumber,
            status: a.status,
            arrivedAt: a.arrivedAt,
            completedAt: a.completedAt,
            failedAt: a.failedAt,
            lateMinutes: a.driverLateMinutes != null ? toNumber(a.driverLateMinutes) : null,
            failureReason: a.failureLabel || a.failureReason || null,
            failureNote: a.failureReasonNote || null,
            fee: a.feeAmount != null ? toNumber(a.feeAmount) : null,
            feeWaived: Boolean(a.feeWaived),
            createdAt: a.createdAt,
        }));

        const assignmentRows = assignments.map((e) => ({
            id: e.id,
            bookingId: e.bookingId,
            orderTrackId: e.orderTrackId,
            leg: e.assignmentType,
            action: e.action,
            source: e.source,
            direction: Number(e.toUserId) === employeeId
                ? 'to'
                : Number(e.fromUserId) === employeeId ? 'from' : 'by',
            fromName: e.fromUserId ? fullName(e.fromFirst, e.fromLast, `User ${e.fromUserId}`) : null,
            toName: e.toUserId ? fullName(e.toFirst, e.toLast, `User ${e.toUserId}`) : null,
            actorName: e.actedByUserId ? fullName(e.actorFirst, e.actorLast, `User ${e.actedByUserId}`) : null,
            reason: e.reasonLabel || e.reasonText || null,
            note: e.note || null,
            createdAt: e.createdAt,
        }));

        const ticketRows = tickets.map((t) => ({
            id: t.id,
            ticketNumber: t.ticketNumber,
            subject: t.subject,
            status: t.status,
            priority: t.priority,
            categoryCode: t.categoryCode,
            bookingId: t.bookingId,
            orderTrackId: t.orderTrackId,
            createdAt: t.createdAt,
            lastMessageAt: t.lastMessageAt,
            resolvedAt: t.resolvedAt,
        }));

        const counts = legCounts[0] || {};
        const failedAttempts = attemptRows.filter((a) => a.status === 'failed').length;
        const lateAttempts = attemptRows.filter((a) => a.lateMinutes != null && a.lateMinutes > 0);
        const openTickets = ticketRows.filter((t) => !['closed', 'resolved'].includes(String(t.status))).length;
        const unassignedFrom = assignmentRows.filter(
            (e) => e.direction === 'from' && ['unassign', 'reassign'].includes(String(e.action))
        ).length;

        let capabilities = null;
        try {
            const { getEffectiveShopCapabilities } = require('../../utils/shopAgentContext');
            capabilities = await getEffectiveShopCapabilities({
                id: emp.id,
                roleId: emp.roleId,
                classifiedAsId: CLASSIFIED_AS.LAUNDRY_SHOP_EMPLOYEE,
                employeeOff: emp.employeeOff,
            });
        } catch (_) {
            capabilities = null;
        }

        const lastActiveAt = latestDate(
            statusUpdates[0]?.createdAt,
            attempts[0]?.createdAt,
            assignments.find((e) => Number(e.actedByUserId) === employeeId)?.createdAt,
            completedLegs[0]?.completedAt,
            tickets[0]?.createdAt
        );

        return {
            employee: {
                id: emp.id,
                firstName: emp.firstName,
                lastName: emp.lastName,
                name: fullName(emp.firstName, emp.lastName, `Employee ${emp.id}`),
                email: emp.email,
                phoneNum: emp.phoneNum,
                countryCode: emp.countryCode,
                image: emp.image,
                status: Boolean(emp.status),
                roleId: emp.roleId,
                roleName: emp.roleName,
                isManager,
                driverType: emp.driverType,
                createdAt: emp.createdAt,
                updatedAt: emp.updatedAt,
                lastActiveAt,
            },
            shop: shopRow
                ? {
                    id: shopRow.id,
                    name: shopRow.shopName,
                    ownerId: shopRow.agentId,
                    ownerName: fullName(shopRow.ownerFirstName, shopRow.ownerLastName, null),
                    ownerEmail: shopRow.ownerEmail,
                    ownerPhone: shopRow.ownerPhone,
                    ownerCountryCode: shopRow.ownerCountryCode,
                    address: [shopRow.streetAddress, shopRow.district, shopRow.postalcode].filter(Boolean).join(', ') || null,
                }
                : null,
            vehicle: vehicle && (vehicle.vehicleName || vehicle.vehicleModel || vehicle.vehicleType)
                ? {
                    type: vehicle.vehicleType || null,
                    name: vehicle.vehicleName || null,
                    model: vehicle.vehicleModel || null,
                    year: vehicle.vehicleYear || null,
                    colour: vehicle.vehicleColour || null,
                    licenceExpiry: vehicle.licExpiryDate || null,
                }
                : null,
            capabilities,
            stats: {
                activeJobs: activeJobs.length,
                activePickups: activeJobs.filter((j) => j.legs.includes('pickup')).length,
                activeDeliveries: activeJobs.filter((j) => j.legs.includes('delivery')).length,
                pickupsDone: toNumber(counts.pickupsDone),
                deliveriesDone: toNumber(counts.deliveriesDone),
                pickupsLast30Days: toNumber(counts.pickups30),
                deliveriesLast30Days: toNumber(counts.deliveries30),
                attempts: attemptRows.length,
                failedAttempts,
                lateArrivals: lateAttempts.length,
                averageLateMinutes: lateAttempts.length
                    ? Math.round(lateAttempts.reduce((s, a) => s + a.lateMinutes, 0) / lateAttempts.length)
                    : 0,
                takenOffJobs: unassignedFrom,
                statusUpdates: statusUpdates.length,
                ticketsRaised: ticketRows.length,
                openTickets,
                shopPendingOrders: shopPendingRows.length,
            },
            activeJobs,
            shopPendingOrders: shopPendingRows.map(presentOrder),
            completedLegs,
            attempts: attemptRows,
            assignments: assignmentRows,
            statusUpdates: statusUpdates.map((h) => ({
                id: h.id,
                bookingId: h.bookingId,
                orderTrackId: h.orderTrackId,
                statusId: h.bookingStatusId,
                status: h.statusTitle,
                createdAt: h.createdAt,
            })),
            tickets: ticketRows,
            listLimit: LIST_LIMIT,
        };
    }
}

const service = new ShopEmployeeOverviewService();
module.exports = service;
module.exports.ShopEmployeeOverviewService = ShopEmployeeOverviewService;
module.exports.pendingLegs = pendingLegs;
module.exports.doneLegs = doneLegs;
