'use strict';

/**
 * Preferred-shop resolution for a returning customer.
 *
 * The shop that last completed an order for this customer gets a private
 * head-start window before the booking is broadcast to the whole zone, once it
 * has completed at least `preferredShopMinCompletedOrders` (runtime setting,
 * default 2) of this customer's orders in the zone. If that
 * shop cannot take the job — admin restricted it, it is closed, blocked, or no
 * longer offers the selected services — we walk back through the customer's
 * earlier completed orders instead of jumping straight to a full broadcast.
 *
 * Shared by createBooking and the recurring cycle generator so both paths honour
 * the same eligibility rules.
 */
const { shopOwnerBlockReason } = require('../utils/shopOwnerEligibility');
const { Op } = require('sequelize');
const {
    booking,
    addressDb,
    users,
    agentSelectServices,
    bussinessInformation,
} = require('../models');
const { isShopEligibleForBroadcast } = require('../utils/shopWorkingHours');
const { getCountryContextFromZoneId } = require('../utils/countryTimeZone');
const { evaluateShopSlotCapacity } = require('../utils/shopSlotCapacity');
const shopAssignmentPolicyService = require('./Admin/shopAssignmentPolicyService');

const COMPLETED_STATUS_ID = 17;

/**
 * How many completed orders we read to count each shop's jobs for the
 * customer (one small column per row).
 */
const HISTORY_LOOKBACK_ROWS = 500;
const MAX_CANDIDATE_SHOPS = 10;
const DEFAULT_MIN_COMPLETED_ORDERS = 2;

const SKIP_REASONS = Object.freeze({
    NO_HISTORY: 'no_history',
    NO_ELIGIBLE_HISTORY: 'no_eligible_history',
    DISABLED: 'preferred_disabled',
    ERROR: 'resolver_error',
    SLOT_TAKEN: 'slot_taken',
    ASSIGNED_SHOP_INELIGIBLE: 'assigned_shop_ineligible',
    BELOW_MIN_COMPLETED: 'below_min_completed_orders',
});

function normalizeServiceIds(services) {
    return [
        ...new Set(
            (services || [])
                .map((s) => Number(s?.serviceId))
                .filter((id) => Number.isFinite(id) && id > 0)
        ),
    ];
}

/**
 * Shops that completed at least `minCompleted` of the given orders, most
 * recently completed first. `rows` are the customer's completed orders, newest
 * first ({ laundryShopId }).
 *
 * @returns {{ shopIds: number[], anyHistory: boolean }}
 */
function rankShopsByCompletedOrders(rows, minCompleted, maxShops = MAX_CANDIDATE_SHOPS) {
    const min = Math.max(1, Number.parseInt(minCompleted, 10) || 1);
    const counts = new Map();
    const order = [];
    for (const row of rows || []) {
        const shopId = Number(row?.laundryShopId);
        if (!Number.isFinite(shopId) || shopId <= 0) continue;
        if (!counts.has(shopId)) order.push(shopId);
        counts.set(shopId, (counts.get(shopId) || 0) + 1);
    }
    const shopIds = order
        .filter((id) => counts.get(id) >= min)
        .slice(0, maxShops);
    return { shopIds, anyHistory: order.length > 0 };
}

async function getMinCompletedOrders() {
    try {
        const runtimeSettings = require('./Admin/runtimeSettingsService');
        const value = await runtimeSettings.getInteger('preferredShopMinCompletedOrders');
        return Number.isInteger(value) && value >= 1 ? value : DEFAULT_MIN_COMPLETED_ORDERS;
    } catch (err) {
        console.warn(
            '[preferredShopResolver] min completed orders setting skipped:',
            err?.message || err
        );
        return DEFAULT_MIN_COMPLETED_ORDERS;
    }
}

/**
 * Laundry shop address IDs that completed at least `minCompleted` of this
 * customer's orders in this zone, most recent first.
 */
async function getCompletedShopHistory(customerId, zoneId, minCompleted) {
    const rows = await booking.findAll({
        where: {
            customerId,
            zoneId,
            bookingStatusId: COMPLETED_STATUS_ID,
            laundryShopId: { [Op.ne]: null },
        },
        attributes: ['laundryShopId'],
        order: [['updatedAt', 'DESC']],
        limit: HISTORY_LOOKBACK_ROWS,
    });
    return rankShopsByCompletedOrders(rows, minCompleted);
}

/** Load candidate shops with everything eligibility needs, in one query. */
async function loadCandidateShops(shopAddressIds, zoneId, requiredServiceIds) {
    if (!shopAddressIds.length) return [];

    const rows = await addressDb.findAll({
        where: {
            id: { [Op.in]: shopAddressIds },
            zoneId,
            addressType: 'LaundaryShopAddress',
        },
        attributes: ['id', 'status', 'zoneId', 'userId'],
        include: [
            {
                model: users,
                attributes: ['id', 'firstName', 'lastName', 'email', 'status', 'agentApprovalStatus'],
                required: true,
                include: [
                    {
                        model: agentSelectServices,
                        as: 'agentServices',
                        where: {
                            serviceId: {
                                [Op.in]: requiredServiceIds.length
                                    ? requiredServiceIds
                                    : [0],
                            },
                            status: true,
                        },
                        attributes: ['id', 'serviceId'],
                        required: false,
                    },
                    {
                        model: bussinessInformation,
                        as: 'businessInfo',
                        attributes: ['shopName'],
                        required: false,
                    },
                ],
            },
        ],
    });

    const byId = new Map(rows.map((row) => [Number(row.id), row]));
    return shopAddressIds.map((id) => byId.get(id)).filter(Boolean);
}

function offersAllServices(shop, requiredServiceIds) {
    if (!requiredServiceIds.length) return false;
    const offered = new Set(
        (shop.user?.agentServices || []).map((a) => Number(a.serviceId))
    );
    return requiredServiceIds.every((id) => offered.has(id));
}

/**
 * Pick the preferred shop for a booking.
 *
 * @returns {Promise<{shop: object|null, skipReason: string|null, candidateShopIds: number[]}>}
 */
async function resolvePreferredShop({
    customerId,
    zoneId,
    services,
    collectionDate = null,
    collectionTimeFrom = null,
    collectionTimeTo = null,
    deliveryDate = null,
    deliveryTimeFrom = null,
    deliveryTimeTo = null,
    excludeBookingId = null,
    /** Override the runtime setting (tests). */
    minCompletedOrders = null,
} = {}) {
    const emptyResult = (skipReason) => ({
        shop: null,
        skipReason,
        candidateShopIds: [],
    });

    try {
        if (!customerId || !zoneId) return emptyResult(SKIP_REASONS.NO_HISTORY);

        const requiredServiceIds = normalizeServiceIds(services);
        const minCompleted =
            minCompletedOrders != null
                ? Math.max(1, Number.parseInt(minCompletedOrders, 10) || 1)
                : await getMinCompletedOrders();
        const { shopIds: history, anyHistory } = await getCompletedShopHistory(
            customerId,
            zoneId,
            minCompleted
        );

        // Admin preferred-shop assignment wins over completed-order history.
        let assignedShopId = null;
        try {
            const customerShopAssignmentService = require('./Admin/customerShopAssignmentService');
            assignedShopId =
                await customerShopAssignmentService.getActiveAssignmentShopAddressId(
                    customerId
                );
        } catch (err) {
            console.warn(
                '[preferredShopResolver] assignment lookup skipped:',
                err?.message || err
            );
        }

        // When admin has explicitly assigned this customer to a shop, ONLY
        // that shop may receive a preferred window.  History shops (which
        // include the OLD shop before reassignment) must NOT get a private
        // head-start — otherwise the old shop keeps winning orders even after
        // the customer was moved.  If the assigned shop is ineligible the
        // booking falls through to a normal zone broadcast where every shop
        // competes equally.
        const hasAdminAssignment = assignedShopId != null;

        const candidateIds = [];
        const seenIds = new Set();
        if (assignedShopId) {
            const aid = Number(assignedShopId);
            if (Number.isFinite(aid) && aid > 0) {
                candidateIds.push(aid);
                seenIds.add(aid);
            }
        }
        if (!hasAdminAssignment) {
            for (const id of history) {
                if (seenIds.has(id)) continue;
                seenIds.add(id);
                candidateIds.push(id);
                if (candidateIds.length >= MAX_CANDIDATE_SHOPS) break;
            }
        }

        if (!candidateIds.length) {
            // Completed orders exist, but no shop has done enough of them yet.
            return emptyResult(
                anyHistory ? SKIP_REASONS.BELOW_MIN_COMPLETED : SKIP_REASONS.NO_HISTORY
            );
        }

        const candidates = await loadCandidateShops(
            candidateIds,
            zoneId,
            requiredServiceIds
        );
        if (!candidates.length) {
            return {
                shop: null,
                skipReason: SKIP_REASONS.NO_ELIGIBLE_HISTORY,
                candidateShopIds: candidateIds,
            };
        }

        const { preferredExcluded } =
            await shopAssignmentPolicyService.getRestrictedShopUserIds();

        const customerShopExclusionService = require('./Admin/customerShopExclusionService');
        const customerExcludedShopIds =
            await customerShopExclusionService.getExcludedShopAddressIds(
                customerId
            );

        // Shop hours and the pickup slot are checked in the zone's country zone.
        const countryCtx = await getCountryContextFromZoneId(zoneId);
        const pickup =
            collectionDate && collectionTimeFrom && collectionTimeTo
                ? { collectionDate, collectionTimeFrom, collectionTimeTo }
                : null;
        const requestedWindow = {
            collectionDate,
            collectionTimeFrom,
            collectionTimeTo,
            deliveryDate,
            deliveryTimeFrom,
            deliveryTimeTo,
        };

        // A shop rejected only because its schedule is full is a different
        // signal from "this customer has no usable history" — keep it so the
        // booking row records why phase 1 was skipped.
        let sawSlotClash = false;

        for (const shop of candidates) {
            const ownerId = Number(shop.user?.id || shop.userId);
            if (!ownerId) continue;

            // Shop address deactivated by admin.
            if (shop.status === false) continue;

            // Account blocked, or registration not approved (pending onboarding
            // request / rejected) — cannot work the order.
            if (shopOwnerBlockReason(shop.user)) continue;

            if (!offersAllServices(shop, requiredServiceIds)) continue;

            // Admin took this shop out of preferred routing (or put it on hold).
            if (preferredExcluded.has(ownerId)) continue;

            // Customer excluded from this shop (dissatisfaction / ops block).
            if (customerExcludedShopIds.has(Number(shop.id))) continue;

            const openForPickup = await isShopEligibleForBroadcast(
                ownerId,
                countryCtx.countryId,
                pickup
            );
            if (!openForPickup) continue;

            // No room left in this booking's pickup / delivery slot for the shop.
            const slotCapacity = await evaluateShopSlotCapacity(ownerId, shop.id, requestedWindow, {
                excludeBookingId,
            });
            if (!slotCapacity.allowed) {
                sawSlotClash = true;
                continue;
            }

            return { shop, skipReason: null, candidateShopIds: candidateIds };
        }

        return {
            shop: null,
            skipReason: hasAdminAssignment
                ? SKIP_REASONS.ASSIGNED_SHOP_INELIGIBLE
                : sawSlotClash
                    ? SKIP_REASONS.SLOT_TAKEN
                    : SKIP_REASONS.NO_ELIGIBLE_HISTORY,
            candidateShopIds: candidateIds,
        };
    } catch (err) {
        console.error('[preferredShopResolver] error:', err?.message || err);
        return emptyResult(SKIP_REASONS.ERROR);
    }
}

module.exports = {
    resolvePreferredShop,
    rankShopsByCompletedOrders,
    DEFAULT_MIN_COMPLETED_ORDERS,
    SKIP_REASONS,
    COMPLETED_STATUS_ID,
};
