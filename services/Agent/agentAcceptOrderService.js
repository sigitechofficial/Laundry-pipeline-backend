const {
    booking,
    addressDb,
    bookingHistory,
    proofOfDeliveries,
    sequelize,
} = require("../../models");
const { Op } = require("sequelize");
const {
    ValidationError,
    NotFoundError,
    ConflictError,
} = require("../../middlewares/universalErrorHandler");
const { notifyBookingTakenByAgent } = require("../../utils/bookingTakenNotify");
const agentBookingDeclineService = require("./agentBookingDeclineService");

/**
 * Shared accept logic for REST and socket.
 * @param {number} agentUserId - Shop owner user id
 * @param {number} bookingId
 */
async function acceptOrderForAgent(agentUserId, bookingId) {
    const shopAddress = await addressDb.findOne({
        where: {
            userId: agentUserId,
            addressType: "LaundaryShopAddress",
        },
        attributes: ["id", "zoneId", "userId", "status"],
    });

    if (!shopAddress) {
        throw new NotFoundError("Agent shop address not found");
    }
    if (shopAddress.status === false) {
        throw new ConflictError("Your shop is deactivated and cannot take new orders. Contact support.");
    }

    // Prefer shop owner id for socket room notifications (must match zone owner list).
    const shopOwnerUserId = Number(shopAddress.userId) || Number(agentUserId);

    const bookingRow = await booking.findByPk(bookingId, {
        attributes: [
            "id",
            "zoneId",
            "laundryShopId",
            "bookingStatusId",
            "adminAssignedShopId",
            "customerId",
            "collectionDate",
            "collectionTimeFrom",
            "collectionTimeTo",
            "deliveryDate",
            "deliveryTimeFrom",
            "deliveryTimeTo",
            "preferredShopAgentId",
            "preferredShopBroadcastDone",
            "preferredShopExpiresAt",
        ],
    });

    if (!bookingRow) {
        throw new NotFoundError("Booking not found");
    }

    // A second tap, or HTTP plus the socket accept, arrives after this shop
    // already took the order. That is a success, not "not available".
    const alreadyOurs = await acceptedByThisShop(bookingRow, shopAddress.id);
    if (alreadyOurs) return alreadyOurs;

    if (Number(bookingRow.bookingStatusId) !== 1) {
        throw new ConflictError(
            bookingRow.laundryShopId != null
                ? "This order was already taken"
                : "This order is not available to accept"
        );
    }

    if (bookingRow.laundryShopId != null && bookingRow.laundryShopId !== "") {
        throw new ConflictError("This order was already taken");
    }

    if (Number(bookingRow.zoneId) !== Number(shopAddress.zoneId)) {
        throw new ValidationError("This order is not in your zone");
    }

    if (
        bookingRow.adminAssignedShopId != null &&
        Number(bookingRow.adminAssignedShopId) !== Number(shopAddress.id)
    ) {
        throw new ConflictError(
            "This order is assigned to another shop by admin"
        );
    }

    // Preferred-shop window: only the customer's usual shop may take it until
    // the window ends (other shops may still hold a stale copy of the order).
    if (
        bookingRow.preferredShopAgentId != null &&
        !bookingRow.preferredShopBroadcastDone &&
        Number(bookingRow.preferredShopAgentId) !== Number(shopOwnerUserId) &&
        bookingRow.preferredShopExpiresAt &&
        new Date(bookingRow.preferredShopExpiresAt).getTime() > Date.now()
    ) {
        throw new ConflictError(
            "This order is offered to the customer's usual shop first. If they do not accept it in a few minutes it opens to all shops.",
            { code: "PREFERRED_SHOP_WINDOW" }
        );
    }

    // A shop on marketplace hold may only take work an admin assigned to it.
    if (bookingRow.adminAssignedShopId == null) {
        const shopAssignmentPolicyService = require("../Admin/shopAssignmentPolicyService");
        const held = await shopAssignmentPolicyService.isMarketplaceHeld(
            shopOwnerUserId
        );
        if (held) {
            throw new ConflictError(
                "Your shop is on hold and cannot take new orders. Contact support."
            );
        }

        const customerShopExclusionService = require("../Admin/customerShopExclusionService");
        const customerExcluded =
            await customerShopExclusionService.isCustomerExcludedFromShop(
                bookingRow.customerId,
                shopAddress.id
            );
        if (customerExcluded) {
            throw new ConflictError(
                "This customer is excluded from your shop and cannot be accepted via marketplace."
            );
        }
    }

    // Slot capacity + claim in one transaction, with the shop row locked, so two
    // devices of the same shop cannot both take the last place in a slot.
    // Admin-assigned orders bypass capacity (admin decided).
    const {
        evaluateShopSlotCapacity,
        slotFullMessage,
        SLOT_FULL_CODE,
    } = require("../../utils/shopSlotCapacity");
    let slotRefusal = null;
    const affectedCount = await sequelize.transaction(async (transaction) => {
        if (bookingRow.adminAssignedShopId == null) {
            await addressDb.findByPk(shopAddress.id, {
                attributes: ["id"],
                lock: transaction.LOCK.UPDATE,
                transaction,
            });
            const slot = await evaluateShopSlotCapacity(
                shopOwnerUserId,
                shopAddress.id,
                bookingRow.get({ plain: true }),
                { excludeBookingId: bookingId, transaction }
            );
            if (!slot.allowed) {
                slotRefusal = slot;
                return 0;
            }
        }
        const [count] = await booking.update(
            {
                bookingStatusId: 3,
                laundryShopId: shopAddress.id,
                adminAssignedShopId: null,
                driverId: agentUserId,
            },
            {
                where: {
                    id: bookingId,
                    laundryShopId: null,
                    bookingStatusId: 1,
                },
                transaction,
            }
        );
        return count;
    });

    if (slotRefusal) {
        const { getShopAcceptCapacityStatus } = require("../../utils/shopAcceptCapacity");
        const { notifyShopAcceptCapacity } = require("../../utils/shopAcceptCapacityNotify");
        const status = await getShopAcceptCapacityStatus(shopOwnerUserId).catch(() => null);
        const message = slotFullMessage(slotRefusal);
        notifyShopAcceptCapacity(shopOwnerUserId, {
            capacity: status,
            message,
            reachedToast: true,
        });
        throw new ConflictError(message, {
            code: SLOT_FULL_CODE,
            capacity: status,
            slot: slotRefusal,
        });
    }

    if (!affectedCount) {
        const latest = await booking.findByPk(bookingId, {
            attributes: ["id", "laundryShopId", "bookingStatusId"],
        });
        const wonByUs = latest && (await acceptedByThisShop(latest, shopAddress.id));
        if (wonByUs) return wonByUs;
        throw new ConflictError("This order was already taken");
    }

    try {
        const shopAssignmentAuditService = require("../Admin/shopAssignmentAuditService");
        await shopAssignmentAuditService.recordShopAssignment({
            bookingId,
            fromShopId: null,
            toShopId: shopAddress.id,
            actedByUserId: shopOwnerUserId,
            source: "agent_accept",
            note: "Shop accepted marketplace order",
        });
    } catch (auditErr) {
        console.warn(
            "[acceptOrder] shop audit skipped:",
            auditErr?.message || auditErr
        );
    }

    try {
        const { lockBookingRateSnapshot } = require("../../utils/bookingRateSnapshot");
        await lockBookingRateSnapshot(bookingId, { source: "accepted" });
    } catch (snapErr) {
        console.error(
            "[acceptOrder] rate snapshot lock failed:",
            snapErr.message
        );
    }

    const now = new Date();
    const dateStr = now.toISOString().split("T")[0];
    const timeStr = now.toTimeString().slice(0, 8);

    await bookingHistory.bulkCreate(
        [2, 3].map((statusId) => ({
            bookingId,
            bookingStatusId: statusId,
            date: dateStr,
            time: timeStr,
        }))
    );

    // Live banner + admin snapshot: history row must exist before we count.
    let capacity = null;
    try {
        const { getShopAcceptCapacityStatus } = require("../../utils/shopAcceptCapacity");
        const { notifyShopAcceptCapacity } = require("../../utils/shopAcceptCapacityNotify");
        capacity = await getShopAcceptCapacityStatus(shopOwnerUserId);
        notifyShopAcceptCapacity(shopOwnerUserId, { capacity });
    } catch (capErr) {
        console.warn(
            "[acceptOrder] accept capacity notify skipped:",
            capErr?.message || capErr
        );
    }

    await agentBookingDeclineService.clearDeclinesForBooking(bookingId);

    await notifyBookingTakenByAgent({
        bookingId,
        zoneId: bookingRow.zoneId,
        assignedUserId: shopOwnerUserId,
        source: "agent",
        // Hard-exclude acceptor so they never get "accepted by another agent".
        excludeUserIds: [shopOwnerUserId, agentUserId],
    });

    // Auto-assign after accept — must not fail the accept itself
    let autoAssigned = null;
    try {
        const autoAssignService = require("./autoAssignService");
        const auto = await autoAssignService.tryAutoAssignAfterAccept({
            shopAgentId: shopOwnerUserId,
            bookingId: Number(bookingId),
            actedByUserId: Number(agentUserId),
        });
        autoAssigned = await describeAutoAssignment(auto, shopOwnerUserId);
    } catch (autoErr) {
        console.error(
            "[acceptOrder] auto-assign after accept failed:",
            autoErr.message
        );
    }

    return {
        bookingId: Number(bookingId),
        laundryShopId: shopAddress.id,
        bookingStatusId: 3,
        ...(capacity ? { capacity } : {}),
        // A staff member the shop's auto-assign gave the job to (not the owner),
        // so the app can say who and offer to keep, change or take it back.
        autoAssigned,
    };
}

/**
 * { userId, name, pickup, delivery } when auto-assign gave the order to a staff
 * member other than the shop owner; null otherwise (off, nobody free, owner fallback).
 */
async function describeAutoAssignment(auto, shopOwnerUserId) {
    if (!auto || auto.skipped || auto.assignedTo == null) return null;
    if (Number(auto.assignedTo) === Number(shopOwnerUserId)) return null;
    const { users } = require("../../models");
    const u = await users.findByPk(Number(auto.assignedTo), {
        attributes: ["id", "firstName", "lastName"],
    });
    const scope = String(auto.scope || "both").toLowerCase();
    return {
        userId: Number(auto.assignedTo),
        name: u ? [u.firstName, u.lastName].filter(Boolean).join(" ").trim() || `Staff #${u.id}` : `Staff #${auto.assignedTo}`,
        pickup: scope === "pickup" || scope === "both",
        delivery: scope === "delivery" || scope === "both",
    };
}

/** This shop already holds the order (a repeat accept). Null when it does not. */
async function acceptedByThisShop(bookingRow, shopAddressId) {
    if (bookingRow.laundryShopId == null || bookingRow.laundryShopId === "") return null;
    if (Number(bookingRow.laundryShopId) !== Number(shopAddressId)) return null;
    const status = Number(bookingRow.bookingStatusId);
    // 1 is still open. 2 and 3 are the statuses accept writes.
    if (status === 1 || !Number.isInteger(status)) return null;
    return {
        bookingId: Number(bookingRow.id),
        laundryShopId: Number(shopAddressId),
        bookingStatusId: status,
        alreadyAccepted: true,
    };
}

module.exports = {
    acceptOrderForAgent,
    acceptedByThisShop,
    describeAutoAssignment,
};
