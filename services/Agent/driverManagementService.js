require("dotenv").config();
const {
    users,
    bussinessInformation,
    driverInZones,
    addressDb,
    booking,
    bookingHistory,
    bookingStatus,
    staffUnassignReason,
} = require('../../models');
const { Op } = require('sequelize');
const {
    NotFoundError,
    ValidationError,
} = require('../../middlewares/universalErrorHandler');
const { bookingWallClockNow } = require('../../utils/countryTimeZone');
const assignmentAuditService = require('./assignmentAuditService');
const liveTrackingRtdb = require('../../utils/liveTrackingRtdb');
const { assertLegAssignable } = require('../../utils/attemptRescheduleGuard');
const {
    notifyStaffAssignmentChange,
} = require('../../utils/staffAssignmentNotify');

/** Delivered / Completed / Cancelled / Refunded — no staff unassign. */
const TERMINAL_UNASSIGN_STATUSES = new Set([16, 17, 19, 21]);

// Items are at the shop (8) through out for delivery / delivery failed (15),
// plus Return to Processing (20): the pickup leg is finished.
const PICKUP_DONE_STATUSES = new Set([8, 9, 10, 11, 12, 13, 14, 15, 20]);
// A job is "being done right now" in these statuses (on the road / at the door).
const ON_THE_ROAD = { pickup: [4, 5, 6, 7], delivery: [13, 14] };
// Jobs still waiting for the assignee (not yet done).
const OPEN_LEG = { pickup: [2, 3, 4, 5, 6, 7], delivery: [12, 13, 14, 15] };

const LAUNDRY_SHOP_DRIVER_ROLE_ID = 6;
const LAUNDRY_SHOP_MANAGER_ROLE_ID = 8;
const ASSIGNABLE_STAFF_ROLE_IDS = [
    LAUNDRY_SHOP_DRIVER_ROLE_ID,
    LAUNDRY_SHOP_MANAGER_ROLE_ID,
];

/**
 * Agent Driver / Staff Assignment Service
 * Shop owner assigns, unassigns, and reassigns pickup/delivery staff on bookings.
 */
class AgentDriverManagementService {

    async _getShopContext(agentId) {
        const shopAddress = await addressDb.findOne({
            where: {
                userId: agentId,
                addressType: 'LaundaryShopAddress',
            },
            attributes: ['id', 'zoneId', 'userId'],
        });
        if (!shopAddress) {
            throw new NotFoundError('Agent shop address not found');
        }

        const business = await bussinessInformation.findOne({
            where: { agentId },
            attributes: ['id', 'shopAddressId', 'agentId'],
        });

        return { shopAddress, business };
    }

    async _assertBookingOwnedByShop(bookingId, shopAddressId) {
        const row = await booking.findByPk(bookingId);
        if (!row) {
            throw new NotFoundError('Booking not found');
        }
        if (Number(row.laundryShopId) !== Number(shopAddressId)) {
            throw new ValidationError('This booking does not belong to your shop');
        }
        return row;
    }

    async _assertAssignableStaff(agentId, staffId) {
        const staffIdNum = Number(staffId);
        if (!staffIdNum) {
            throw new ValidationError('staffId / driverId is required');
        }

        // Owner may assign themselves
        if (staffIdNum === Number(agentId)) {
            return { id: staffIdNum, isOwner: true };
        }

        const staff = await users.findOne({
            where: {
                id: staffIdNum,
                employeeOff: agentId,
                classifiedAsId: 1,
                status: true,
            },
            attributes: ['id', 'firstName', 'lastName', 'email', 'roleId', 'image', 'status'],
        });

        if (!staff) {
            throw new ValidationError(
                'Selected staff is not an active employee of this shop'
            );
        }

        return { ...staff.get({ plain: true }), isOwner: false };
    }

    _staffName(staff) {
        const name = `${staff.firstName || ''} ${staff.lastName || ''}`.trim();
        return name || 'This staff member';
    }

    /**
     * Open jobs per staff member of this shop, so the owner can pick someone who
     * is free: { [userId]: { activeJobs, onTheRoad } }.
     */
    async _staffWorkload(shopAddressId, staffIds) {
        const out = {};
        for (const id of staffIds) out[Number(id)] = { activeJobs: 0, onTheRoad: false };
        if (!shopAddressId || !staffIds.length) return out;
        const rows = await booking.findAll({
            where: {
                laundryShopId: shopAddressId,
                [Op.or]: [
                    { driverId: { [Op.in]: staffIds }, bookingStatusId: { [Op.in]: OPEN_LEG.pickup } },
                    { deliveryDriverId: { [Op.in]: staffIds }, bookingStatusId: { [Op.in]: OPEN_LEG.delivery } },
                ],
            },
            attributes: ['id', 'driverId', 'deliveryDriverId', 'bookingStatusId'],
            raw: true,
        });
        for (const r of rows) {
            const status = Number(r.bookingStatusId);
            const pickupBy = Number(r.driverId);
            const deliveryBy = Number(r.deliveryDriverId);
            if (out[pickupBy] && OPEN_LEG.pickup.includes(status)) {
                out[pickupBy].activeJobs += 1;
                if (ON_THE_ROAD.pickup.includes(status)) out[pickupBy].onTheRoad = true;
            }
            if (out[deliveryBy] && OPEN_LEG.delivery.includes(status)) {
                out[deliveryBy].activeJobs += 1;
                if (ON_THE_ROAD.delivery.includes(status)) out[deliveryBy].onTheRoad = true;
            }
        }
        return out;
    }

    _assignmentField(assignmentType) {
        const type = String(assignmentType || 'pickup').toLowerCase();
        if (type === 'delivery') {
            return { field: 'deliveryDriverId', label: 'delivery' };
        }
        return { field: 'driverId', label: 'pickup' };
    }

    /** History stamp on the booking's operational clock, not the device's. */
    async _writeAssignmentHistory(bookingId, statusId) {
        const { date, time } = await bookingWallClockNow(bookingId);
        await bookingHistory.create({
            date,
            time,
            bookingId,
            bookingStatusId: statusId,
        });
    }

    /**
     * Mid-trip assign/unassign: keep RTDB publisher on the current assignee.
     * No-ops when there is no active session (status 3, closed, etc.).
     */
    async _syncLiveTrackingAssignee(bookingId, newUserId) {
        try {
            await liveTrackingRtdb.reassignLiveTrackingAgent(
                bookingId,
                Number(newUserId)
            );
        } catch (err) {
            console.warn(
                '[assign] live tracking reassign failed:',
                err?.message || err
            );
        }
    }

    /**
     * List laundry-shop drivers for this agent (fixes hardcoded laundaryShopId: 1).
     */
    async agnetDrivers(agentId) {
        const { business, shopAddress } = await this._getShopContext(agentId);

        const whereZone = business?.id
            ? { laundaryShopId: business.id }
            : {};

        let driverFound = [];
        if (business?.id) {
            driverFound = await driverInZones.findAll({
                where: whereZone,
                include: [
                    {
                        model: users,
                        as: 'driverInZone',
                        where: {
                            classifiedAsId: 1,
                            employeeOff: agentId,
                            roleId: { [Op.in]: ASSIGNABLE_STAFF_ROLE_IDS },
                            status: true,
                        },
                        attributes: ['id', 'firstName', 'lastName', 'email', 'image', 'phoneNum', 'status'],
                        required: true,
                    },
                ],
                attributes: ['id', 'status', 'cityId', 'countryId', 'zoneId', 'laundaryShopId'],
            });
        }

        // Fallback: employees with driver role even if driverInZones row is missing/mislinked
        const drivers = await users.findAll({
            where: {
                employeeOff: agentId,
                classifiedAsId: 1,
                roleId: { [Op.in]: ASSIGNABLE_STAFF_ROLE_IDS },
                status: true,
            },
            attributes: ['id', 'firstName', 'lastName', 'email', 'image', 'phoneNum', 'status', 'roleId'],
        });

        const workload = await this._staffWorkload(
            shopAddress?.id,
            drivers.map((d) => Number(d.id))
        );
        const withWorkload = drivers.map((d) => ({
            ...d.get({ plain: true }),
            ...(workload[Number(d.id)] || { activeJobs: 0, onTheRoad: false }),
        }));

        return {
            driverFound,
            drivers: withWorkload,
        };
    }


    /**
     * assignmentType maps to booking fields:
     * - pickup → driverId only
     * - delivery → deliveryDriverId only
     * - both → both legs (same staff)
     * Opt-in: alsoAssignDelivery=true with pickup also assigns delivery.
     */
    _legsToAssign(assignmentType, { alsoAssignDelivery } = {}) {
        const type = String(assignmentType || 'pickup').toLowerCase();
        if (type === 'delivery') return ['delivery'];
        if (type === 'both') return ['pickup', 'delivery'];
        if (type === 'pickup' && alsoAssignDelivery === true) {
            return ['pickup', 'delivery'];
        }
        return ['pickup'];
    }

    async listStaffUnassignReasons() {
        const rows = await staffUnassignReason.findAll({
            where: { status: true },
            attributes: ['id', 'label', 'sortOrder', 'isOther'],
            order: [
                ['sortOrder', 'ASC'],
                ['id', 'ASC'],
            ],
        });
        return {
            reasons: rows.map((r) => r.get({ plain: true })),
        };
    }

    async _resolveUnassignReason(data) {
        const reasonId = data.reasonId != null ? Number(data.reasonId) : null;
        const note =
            data.note != null && String(data.note).trim() !== ''
                ? String(data.note).trim()
                : null;

        if (!reasonId || Number.isNaN(reasonId)) {
            throw new ValidationError(
                'Please select a reason for unassigning this job'
            );
        }

        const reason = await staffUnassignReason.findOne({
            where: { id: reasonId, status: true },
            attributes: ['id', 'label', 'isOther'],
        });
        if (!reason) {
            throw new ValidationError('Invalid unassign reason');
        }

        if (reason.isOther && (!note || note.length < 3)) {
            throw new ValidationError(
                'Please add a short note when selecting Other'
            );
        }

        return {
            reasonId: reason.id,
            reasonText: reason.label,
            note,
        };
    }

    async _assignSingleLeg({
        bookingId,
        bookingRow,
        staff,
        assignmentType,
        agentId,
        actedBy,
    }) {
        const { field, label } = this._assignmentField(assignmentType);
        const fromUserId =
            bookingRow[field] != null ? Number(bookingRow[field]) : null;
        const hadPriorAssignee =
            fromUserId != null && fromUserId !== Number(staff.id);
        const action = hadPriorAssignee ? 'reassign' : 'assign';

        await booking.update({ [field]: staff.id }, { where: { id: bookingId } });
        // Keep in-memory row in sync for multi-leg assigns
        bookingRow[field] = staff.id;

        await this._writeAssignmentHistory(bookingId, bookingRow.bookingStatusId);

        await assignmentAuditService.recordEvent({
            bookingId,
            assignmentType: label,
            action,
            fromUserId,
            toUserId: staff.id,
            actedByUserId: actedBy,
            source: 'manual',
        });

        notifyStaffAssignmentChange({
            bookingId,
            orderTrackId: bookingRow.orderTrackId,
            assignmentType: label,
            action,
            toUserId: staff.id,
            fromUserId,
            shopOwnerUserId: agentId,
        }).catch(() => {});

        return { label, action, fromUserId };
    }

    /**
     * Assign pickup or delivery staff. Does NOT jump booking to Out for Delivery.
     * Body: { bookingId, driverId|staffId, assignmentType?: 'pickup'|'delivery'|'both', alsoAssignDelivery?: boolean }
     * Pickup and delivery are independent unless type=both or alsoAssignDelivery=true.
     * @param {number|null} [actorUserId] - user who performed the action (defaults to agentId)
     */
    async assignBookingStaff(data, agentId, actorUserId = null) {
        const {
            bookingId,
            driverId,
            staffId,
            assignmentType = 'pickup',
            alsoAssignDelivery,
        } = data;

        if (!bookingId) {
            throw new ValidationError('bookingId is required');
        }

        const targetStaffId = staffId ?? driverId;
        const { shopAddress } = await this._getShopContext(agentId);
        const bookingRow = await this._assertBookingOwnedByShop(bookingId, shopAddress.id);
        const staff = await this._assertAssignableStaff(agentId, targetStaffId);
        const actedBy = actorUserId != null ? Number(actorUserId) : Number(agentId);

        let legs = this._legsToAssign(assignmentType, { alsoAssignDelivery });
        const statusId = Number(bookingRow.bookingStatusId);
        // A finished, cancelled or refunded order has no job left to hand out.
        if (TERMINAL_UNASSIGN_STATUSES.has(statusId)) {
            throw new ValidationError(
                'This order is delivered, completed, cancelled or refunded, so it cannot be assigned.'
            );
        }
        // Once the items reached the shop the pickup is over: only delivery is left.
        if (PICKUP_DONE_STATUSES.has(statusId)) {
            const wantsPickupOnly =
                legs.includes('pickup') && !legs.includes('delivery');
            if (wantsPickupOnly) {
                throw new ValidationError(
                    'The pickup for this order is already done. Assign a delivery driver instead.'
                );
            }
            legs = legs.filter((leg) => leg !== 'pickup');
        }
        // Delivery staff only when the order is ready to send (facility complete+).
        if (statusId < 12) {
            const wantsDeliveryOnly =
                legs.includes('delivery') && !legs.includes('pickup');
            if (wantsDeliveryOnly) {
                throw new ValidationError(
                    'Assign a delivery driver after the order is completed at the facility and ready to send.'
                );
            }
            legs = legs.filter((leg) => leg !== 'delivery');
        }
        if (!legs.length) {
            throw new ValidationError('No assignment to apply');
        }
        // Picking the person who already has the job changes nothing: say so
        // instead of sending them the same "new job" push again.
        const requestedLegs = legs;
        legs = legs.filter((leg) => {
            const { field } = this._assignmentField(leg);
            return bookingRow[field] == null || Number(bookingRow[field]) !== Number(staff.id);
        });
        if (!legs.length) {
            if (staff.isOwner) {
                // A new order is already held by the owner: "I'll do it myself" just keeps it.
                return {
                    message: 'This job is with you',
                    bookingId: Number(bookingId),
                    assignmentType: requestedLegs.length > 1 ? 'both' : requestedLegs[0],
                    assignedLegs: [],
                    unchanged: true,
                    assignedTo: { id: staff.id, firstName: null, lastName: null, isOwner: true },
                };
            }
            throw new ValidationError(`${this._staffName(staff)} already has this job.`);
        }
        assertLegAssignable(bookingRow, legs);

        const results = [];
        for (const leg of legs) {
            results.push(
                await this._assignSingleLeg({
                    bookingId,
                    bookingRow,
                    staff,
                    assignmentType: leg,
                    agentId,
                    actedBy,
                })
            );
        }

        // Live tracking follows the assignee of the leg(s) we just set.
        await this._syncLiveTrackingAssignee(bookingId, staff.id);

        const labels = results.map((r) => r.label);
        const message =
            labels.length > 1
                ? `Pickup and delivery assigned to the same staff`
                : `${labels[0]} staff assigned successfully`;

        return {
            message,
            bookingId: Number(bookingId),
            assignmentType: labels.length > 1 ? 'both' : labels[0],
            assignedLegs: labels,
            assignedTo: {
                id: staff.id,
                firstName: staff.firstName || null,
                lastName: staff.lastName || null,
                isOwner: !!staff.isOwner,
            },
        };
    }

    /**
     * Backward-compatible wrapper — assigns pickup staff without forcing Out for Delivery.
     */
    async agentAssignBookingToLaundryDriver(data, agentId, actorUserId = null) {
        return this.assignBookingStaff(
            { ...data, assignmentType: 'pickup' },
            agentId,
            actorUserId
        );
    }

    /**
     * Unassign staff: return pickup/delivery field to shop owner (shop-held).
     * Requires reasonId (+ note when reason is Other).
     * When opts.selfOnly is true, only the current assignee may return that leg.
     */
    async unassignBookingStaff(data, agentId, actorUserId = null, opts = {}) {
        const {
            bookingId,
            assignmentType = 'pickup',
        } = data;
        if (!bookingId) {
            throw new ValidationError('bookingId is required');
        }

        const reasonMeta = await this._resolveUnassignReason(data);

        const { shopAddress } = await this._getShopContext(agentId);
        const bookingRow = await this._assertBookingOwnedByShop(bookingId, shopAddress.id);
        const { field, label } = this._assignmentField(assignmentType);
        const fromUserId =
            bookingRow[field] != null ? Number(bookingRow[field]) : null;
        const actedBy = actorUserId != null ? Number(actorUserId) : Number(agentId);
        const statusId = Number(bookingRow.bookingStatusId);

        if (TERMINAL_UNASSIGN_STATUSES.has(statusId)) {
            throw new ValidationError(
                'Cannot unassign a delivered, completed, cancelled, or refunded booking'
            );
        }

        if (opts.selfOnly === true) {
            if (fromUserId == null || fromUserId !== actedBy) {
                throw new ValidationError(
                    'You can only return a job that is assigned to you'
                );
            }
            // Shop-held already — nothing to do
            if (fromUserId === Number(agentId)) {
                return {
                    message: `${label} is already with the shop owner`,
                    bookingId: Number(bookingId),
                    assignmentType: label,
                    assignedTo: { id: agentId, isOwner: true },
                };
            }
            // The driver is holding the customer's items: they must bring them in.
            if (label === 'pickup' && (statusId === 6 || statusId === 7)) {
                throw new ValidationError(
                    "You have the customer's items. Take them to the shop, or call the office if you cannot."
                );
            }
            // Pickup already completed at facility — driver cannot self-unassign.
            if (label === 'pickup' && statusId >= 8) {
                throw new ValidationError(
                    'Pickup is already completed. You cannot unassign this job.'
                );
            }
            // Delivery trip already started.
            if (label === 'delivery' && statusId >= 13) {
                throw new ValidationError(
                    'Delivery has already started. You cannot unassign this job.'
                );
            }
        }

        // Keep jobs shop-owned (same pattern as accept/admin assign)
        await booking.update(
            { [field]: agentId },
            { where: { id: bookingId } }
        );

        await this._writeAssignmentHistory(bookingId, bookingRow.bookingStatusId);

        const auditSource = opts.selfOnly === true ? 'self_return' : 'manual';
        await assignmentAuditService.recordEvent({
            bookingId,
            assignmentType: label,
            action: 'unassign',
            fromUserId,
            toUserId: Number(agentId),
            actedByUserId: actedBy,
            source: auditSource,
            reasonId: reasonMeta.reasonId,
            reasonText: reasonMeta.reasonText,
            note: reasonMeta.note,
        });

        await this._syncLiveTrackingAssignee(bookingId, agentId);

        let returnedByName = null;
        if (auditSource === 'self_return' && fromUserId != null) {
            const who = await users.findByPk(fromUserId, { attributes: ['firstName', 'lastName'] });
            returnedByName = who ? this._staffName(who) : null;
        }
        notifyStaffAssignmentChange({
            bookingId,
            orderTrackId: bookingRow.orderTrackId,
            assignmentType: label,
            action: auditSource === 'self_return' ? 'self_return' : 'unassign',
            toUserId: Number(agentId),
            fromUserId,
            shopOwnerUserId: agentId,
            returnedByName,
            reasonText: reasonMeta.reasonText,
            // Driver was on the way / at the door: the customer is waiting.
            urgent: ON_THE_ROAD[label].includes(statusId),
        }).catch(() => {});

        return {
            message:
                opts.selfOnly === true
                    ? `${label} returned to shop owner — you are no longer assigned`
                    : `${label} staff unassigned; job returned to shop owner`,
            bookingId: Number(bookingId),
            assignmentType: label,
            assignedTo: { id: agentId, isOwner: true },
            reason: {
                id: reasonMeta.reasonId,
                label: reasonMeta.reasonText,
                note: reasonMeta.note,
            },
        };
    }

    /**
     * A failed pickup / delivery hands the job back to the shop owner.
     *
     * The next try is on a new slot the customer picks later, so it goes to
     * whoever is free then (the owner assigns, like any shop-held job) instead
     * of staying stuck with the driver who failed. The driver's attempt stays in
     * booking_attempts (their history, hours and fee records keep it), and the
     * hand-back is in the assignment audit with source 'attempt_failed'.
     *
     * `movedByCustomer`: the customer moved the slot while the driver was out. Same hand-back,
     * audit source 'customer_moved'; the caller tells everybody (utils/tripEndedNotify.js).
     *
     * System action: no shop-context check (the caller already validated the
     * driver and the booking). Never throws — a failed attempt must still count.
     *
     * @returns {Promise<{released: boolean, fromUserId: number|null, ownerId: number|null}>}
     */
    async releaseLegAfterFailedAttempt({ bookingId, attemptType, failedByUserId = null, movedByCustomer = false }) {
        const label = attemptType === 'delivery' ? 'delivery' : 'pickup';
        const field = label === 'delivery' ? 'deliveryDriverId' : 'driverId';
        const result = { released: false, fromUserId: null, ownerId: null };
        try {
            const row = await booking.findByPk(bookingId, {
                attributes: ['id', 'orderTrackId', 'bookingStatusId', 'driverId', 'deliveryDriverId', 'laundryShopId', 'adminAssignedShopId'],
            });
            if (!row) return result;
            const shopAddressId = row.laundryShopId || row.adminAssignedShopId;
            const shop = shopAddressId
                ? await addressDb.findByPk(shopAddressId, { attributes: ['id', 'userId'], paranoid: false })
                : null;
            const ownerId = shop?.userId ? Number(shop.userId) : null;
            const fromUserId = row[field] != null ? Number(row[field]) : null;
            result.ownerId = ownerId;
            result.fromUserId = fromUserId;
            // No shop to hand it to, or the owner already holds it: nothing to move.
            if (!ownerId || fromUserId == null || fromUserId === ownerId) return result;

            // Only move it if it is still the same driver (a manager may have reassigned meanwhile).
            const [changed] = await booking.update(
                { [field]: ownerId },
                { where: { id: bookingId, [field]: fromUserId } }
            );
            if (!changed) return result;
            result.released = true;

            await this._writeAssignmentHistory(bookingId, row.bookingStatusId);
            await assignmentAuditService.recordEvent({
                bookingId,
                assignmentType: label,
                action: 'unassign',
                fromUserId,
                toUserId: ownerId,
                actedByUserId: failedByUserId != null ? Number(failedByUserId) : fromUserId,
                source: movedByCustomer ? 'customer_moved' : 'attempt_failed',
                reasonText: movedByCustomer ? `Customer changed the ${label} time while the driver was out` : label === 'pickup'
                    ? 'Pickup failed — waiting for the customer to reschedule'
                    : 'Delivery failed — waiting for the customer to reschedule',
            });

            if (movedByCustomer) return result;
            const who = await users.findByPk(fromUserId, { attributes: ['firstName', 'lastName'] });
            notifyStaffAssignmentChange({
                bookingId,
                orderTrackId: row.orderTrackId,
                assignmentType: label,
                action: 'attempt_failed',
                toUserId: ownerId,
                fromUserId,
                shopOwnerUserId: ownerId,
                returnedByName: who ? this._staffName(who) : null,
            }).catch(() => {});
        } catch (err) {
            console.error(
                `[assign] release ${label} after failed attempt (booking ${bookingId}) failed:`,
                err?.message || err
            );
        }
        return result;
    }

    /**
     * Reassign to another staff member (atomic field swap).
     */
    async reassignBookingStaff(data, agentId, actorUserId = null) {
        return this.assignBookingStaff(data, agentId, actorUserId);
    }

    /**
     * Owner takes the job themselves for the requested leg (pickup or delivery).
     */
    async agentPickupOrderBySelf(data, agentId, actorUserId = null) {
        const {
            bookingId,
            staffId,
            assignmentType = 'pickup',
            alsoAssignDelivery,
        } = data;
        return this.assignBookingStaff(
            {
                bookingId,
                staffId: staffId != null ? staffId : agentId,
                assignmentType,
                alsoAssignDelivery,
            },
            agentId,
            actorUserId
        );
    }

    /**
     * Monitor board: jobs for this shop, optionally filtered by employee.
     * Query: employeeId?, assignmentType?, statusGroup?
     */
    async getStaffJobs(agentId, query = {}) {
        const { shopAddress } = await this._getShopContext(agentId);
        const {
            employeeId,
            assignmentType = 'pickup',
            statusGroup, // unassigned | assigned | active | all
        } = query;

        const { field } = this._assignmentField(assignmentType);

        const where = {
            laundryShopId: shopAddress.id,
            bookingStatusId: { [Op.notIn]: [16, 17, 18, 19] }, // delivered/completed / cancelled / refunded
        };

        if (employeeId) {
            where[field] = Number(employeeId);
        } else if (statusGroup === 'unassigned') {
            where[field] = agentId;
        } else if (statusGroup === 'assigned') {
            where[field] = { [Op.and]: [{ [Op.ne]: null }, { [Op.ne]: agentId }] };
        }

        const rows = await booking.findAll({
            where,
            attributes: [
                'id',
                'orderTrackId',
                'bookingStatusId',
                'pickupRescheduleRequired',
                'driverId',
                'deliveryDriverId',
                'collectionDate',
                'collectionTimeFrom',
                'collectionTimeTo',
                'deliveryDate',
                'deliveryTimeFrom',
                'deliveryTimeTo',
                'laundryShopId',
                'createdAt',
            ],
            include: [
                ...['pickupAddress', 'dropOffAddress'].map((as) => ({
                    model: addressDb,
                    as,
                    attributes: ['id', 'streetAddress', 'district', 'postalcode', 'lat', 'lng'],
                    required: false,
                })),
                {
                    model: bookingStatus,
                    attributes: ['id', 'title', 'description'],
                    required: false,
                },
                {
                    model: users,
                    as: 'customer',
                    attributes: ['id', 'firstName', 'lastName', 'email', 'phoneNum'],
                    required: false,
                },
                {
                    model: users,
                    as: 'driver',
                    attributes: ['id', 'firstName', 'lastName', 'image'],
                    required: false,
                },
                {
                    model: users,
                    as: 'deliveryDriver',
                    attributes: ['id', 'firstName', 'lastName', 'image'],
                    required: false,
                },
            ],
            order: [['id', 'DESC']],
            limit: 100,
        });

        const jobs = rows.map((row) => {
            const plain = row.get({ plain: true });
            const pickupId = plain.driverId != null ? Number(plain.driverId) : null;
            const deliveryId =
                plain.deliveryDriverId != null ? Number(plain.deliveryDriverId) : null;
            return {
                ...plain,
                pickupAssignedToStaff: pickupId != null && pickupId !== Number(agentId),
                deliveryAssignedToStaff:
                    deliveryId != null && deliveryId !== Number(agentId),
                isPickupUnassigned: pickupId == null || pickupId === Number(agentId),
                isDeliveryUnassigned: deliveryId == null || deliveryId === Number(agentId),
            };
        });

        return { jobs, shopAddressId: shopAddress.id };
    }
}

module.exports = new AgentDriverManagementService();
