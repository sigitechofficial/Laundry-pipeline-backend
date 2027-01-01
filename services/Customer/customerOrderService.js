require("dotenv").config();
const {
    booking,
    customerSelectedService,
    servicePreferences,
    billingDetails,
    bookingHistory,
    users,
    address,
    addressDb,
    zone,
    cities,
    countries,
    bussinessInformation,
    agentSelectServices,
    service,
    categories,
    subCategories,
    OnHoldConfirmation,
    onHoldOption,
    onHoldCustomerOption,
    bookingStatus,
    serviceCategories,
    tip,
    bookingPreference,
    serviceWithPreferences,
    preferenceTypes,
    preferenceValues,
    proofOfDeliveries,
    policy,
    cancellationPolicyConfig,
    noShowPolicyConfig,
    bookingAttempt,
    units,
    customerSelectedServiceAddOn,
    addOnServices,
    customerOriginalServiceSnapshot,
    customerOriginalPreferenceSnapshot,
    customerSelectedServiceLine,
    customerSelectedServiceRepairImage,
    customerSelectedRepairItem,
    customerSelectedRepairItemOption,
    customerSelectedRepairItemImage,
    repairGarment,
    repairOption,
} = require('../../models');
const { zoneCurrency, bookingCurrency } = require('../../utils/zoneCurrency');
const { onHoldCustomerState } = require('../../utils/onHoldCustomerState');
const { summarizeOnHold } = require('../../utils/onHoldSummary');
const { resolveDisplayCurrency } = require('../../utils/resolveDisplayCurrency');
const { Op } = require('sequelize');
const sequelize = require('sequelize');
const { getPublicRefundSummary } = require('../Admin/adminRefundService');
const serviceManagementService = require('../Admin/serviceManagementService');
const addOnServicesService = require('../Admin/addOnServicesService');
const repairCatalogService = require('../Admin/repairCatalogService');
const { warmCurrencySymbols, currencySymbolOf } = require('../../utils/currencySymbols');
const dbModels = require('../../models');
const {
    buildRepairItemsInclude,
    buildBookingLevelRepairItemsInclude,
    hydrateRepairItemsForBooking,
} = require('../../utils/repairBookingInclude');
const {
    saveCollectionImages,
    getCollectionImagesSafe,
} = require('../../utils/bookingCollectionImages');
const {
    replaceServiceLinesForSelectedService,
} = require('../../utils/invoiceLineTotals');
const { sendEvent } = require('../../socket_io');
const {
    ValidationError,
    NotFoundError,
    UnauthorizedError,
    ForbiddenError,
    ConflictError
} = require('../../middlewares/universalErrorHandler');
const { assertDeliveryMeetsTurnaround, earliestDeliveryDate, parseTimeRequiredHours } = require('../../utils/turnaroundTime');
const { sumActiveBookingServicesSubtotal, computePhysicalTotalItems } = require('../../utils/invoiceLineTotals');
const {
    getFrozenCustomerDeclaredServices,
    getAgentAddedServicesForCustomer,
    getBookingRepairItems,
} = require('../Agent/customerDeclaredServicesService');
const { buildPaymentSummary, buildPaymentSummaryForBooking, normalizePaymentType, enrichPaymentSummary } = require('../../utils/invoicePaymentSummary');
const { attachInvoiceBill } = require('../../utils/invoiceBill');
const { literal, fn, col } = require("sequelize");
const moment = require('moment-timezone');
const {
    BOOKING_ACCEPT_WINDOW_MINUTES,
    PREFERRED_SHOP_WINDOW_MINUTES,
    getOrderExpireTime,
    wallClockNow,
} = require('../../utils/bookingTimeZone');
const {
    isAnyShopOpenInZone,
    isPlatformOpenNow,
    isShopEligibleForBroadcast,
} = require('../../utils/shopWorkingHours');
const { getAfterHoursOrderExpireTime } = require('../../utils/afterHoursBooking');
const { resolveBookingOperationalTimeZone } = require('../../utils/countryTimeZone');
const { evaluateShopSlotCapacity } = require('../../utils/shopSlotCapacity');
const {
    buildNewBookingOfferPayload,
} = require('../../utils/newBookingOfferPayload');


// Import stripe functions
const { attachPaymentMethodToCustomer, getIntent, createSetupIntent, createEphemeralKey, paymentIntentGet, createAuthorizationHold } = require('../../controllers/stripe');
const { ensureStripeCustomer } = require('../shared/stripeCustomerService');
const { formatPaymentFailureReason } = require('../../utils/paymentFailureLabels');
const extraTipService = require('./extraTipService');
const { bookingTipAmountFromTips } = require('../../utils/bookingTips');
const { generateOrderTrackId, ensureOrderTrackIds } = require('../../utils/orderTrackId');
const { buildStripeChargePresentation } = require('../../utils/stripePaymentMetadata');
const { getPickupChargeAmount } = require('../../utils/invoicePrepaidDeduction');
const {
    findZones,
    findZoneByPostcode,
} = require('../../utils/findZones');
const zoneCatalogService = require('../Admin/zoneCatalogService');
const { hidePremiumServicesWithoutShop } = require('./premiumServiceAvailability');

// Import coupon service
const couponService = require('./couponService');
const bookingPromotionService = require('../promotions/bookingPromotionService');
const cancelBookingService = require('./cancelBookingService');
const { enqueueEmail } = require('../email/emailOutbox');
const {
    ACCOUNT_BLOCKED_CODE,
    ACCOUNT_BLOCKED_MESSAGE,
    isUserBlocked,
} = require('../../utils/accountBlocked');
const noShowEnforcementService = require('../Agent/noShowEnforcementService');
const { resolveNoShowPolicyForBooking } = require('../../utils/safeNoShowPolicyQuery');
const { buildOrderTrackTimeline } = require('../../utils/orderTrackTimeline');
const {
    attachNoShowPolicyOnBooking,
    attachCancellationPolicyOnBooking,
    snapshotPoliciesOnBooking,
} = require('../../utils/bookingPolicyAttach');

/**
 * Helper Functions (moved from customerOrders controller to avoid circular dependency)
 */


// Address adder function
const { bookingAddressFields } = require('../../utils/shopAddressInput');
const {
    withCustomerBookingLock,
    getIdempotentBookingId,
    rememberIdempotentBookingId,
} = require('../../utils/customerBookingLock');
const { CANCELLED: CANCELLED_STATUS_ID } = require('../../constants/bookingStatusIds');
/** A second identical order (same pickup date, slot, address, services) this soon is a double tap. */
const DUPLICATE_ORDER_WINDOW_MS = 2 * 60 * 1000;

async function addressAdder(addNew, address, type, userId, addressId, cityId, countryId) {
    console.log("Address Data------>", address.lat);
    console.log("Address Data------>", address.lng);
    console.log("City ID----------->", cityId);
    console.log("Country ID-------->", countryId);

    if (addNew) {
        await addressDb.update({ isDefault: false }, { where: { userId } });

        const dropOffAddressData = await addressDb.create({
            ...bookingAddressFields(address),
            userId,
            type,
            cityId,
            countryId,
            isDefault: true,
        });
        return dropOffAddressData.id;
    } else {
        return addressId;
    }
}

// Booking event sent check the shops function
/**
 * Find the preferred shop agent for a customer — the most recent shop that
 * completed an order for them and is still able to take the job.
 *
 * Walks back through earlier completed orders when the latest shop is closed,
 * blocked, no longer offers the services, or has been taken out of preferred
 * routing by an admin. See services/preferredShopResolver.js.
 *
 * Returns the matching addressDb shop row (with .user populated), or null.
 */
async function findPreferredShopForCustomer(customerId, zoneId, services, options = {}) {
    const { resolvePreferredShop } = require('../preferredShopResolver');
    const result = await resolvePreferredShop({
        customerId,
        zoneId,
        services,
        ...options,
    });
    return result.shop;
}

async function bookingEventSentCheckTheShops(
    bookingId,
    zoneId,
    collectionDate,
    collectionTimeTo,
    collectionTimeFrom,
    deliveryDate,
    deliveryTimeTo,
    deliveryTimeFrom,
    services
) {
    // Slots and shop hours are wall clock in the zone's country zone.
    const { getCountryContextFromZoneId } = require("../../utils/countryTimeZone");
    const countryCtx = await getCountryContextFromZoneId(zoneId);
    const resolvedTz = countryCtx.ianaTimeZone;

    console.log(collectionTimeTo);
    console.log(collectionTimeFrom);
    console.log(deliveryDate);
    console.log(deliveryTimeTo);
    console.log(deliveryTimeFrom);

    let getShopsAndOwners = await addressDb.findAll({
        where: {
            zoneId: zoneId,
            addressType: "LaundaryShopAddress",
            // Deactivated shop addresses get no offers (same as preferred routing).
            status: true,
        },
        include: [
            {
                model: users,
                attributes: ["id", "firstName", "email", "lastName", "status", "agentApprovalStatus"],
                required: false,
                include: [
                    {
                        model: agentSelectServices,
                        as: "agentServices",
                        where: {
                            serviceId: {
                                [Op.in]: services.map(service => service.serviceId)
                            },
                            status: true,
                        },
                        attributes: ['id', 'serviceId'],
                        required: false
                    },
                    {
                        model: bussinessInformation,
                        as: "businessInfo",
                        attributes: ["shopName"],
                        required: false
                    },
                ],
            },
        ],
        attributes: ["id", "status", "zoneId", "userId", "lat", "lng"],
    });

    console.log(
        "ðŸš€ ~ getBookingDetails ~ getShopsAndOwners ----------------->:",
        getShopsAndOwners
    );

    let availableShops = [];

    // The customer's distinct selected service IDs. An agent is only eligible
    // for this booking if they actively offer EVERY one of these services.
    const requiredServiceIds = [
        ...new Set(
            (services || [])
                .map((s) => Number(s.serviceId))
                .filter((id) => Number.isFinite(id) && id > 0)
        ),
    ];

    // Shops an admin put on marketplace hold receive no new offers at all.
    const shopAssignmentPolicyService = require('../Admin/shopAssignmentPolicyService');
    const { holdExcluded } =
        await shopAssignmentPolicyService.getRestrictedShopUserIds();

    // Per-customer shop exclusions (admin: customer not satisfied with shop).
    const bookingForCustomer = await booking.findByPk(bookingId, {
        attributes: ['id', 'customerId'],
    });
    const customerShopExclusionService = require('../Admin/customerShopExclusionService');
    const customerExcludedShopIds =
        await customerShopExclusionService.getExcludedShopAddressIds(
            bookingForCustomer?.customerId
        );

    // Count shops in the zone that actively offer ALL selected services,
    // independent of slot/working-hours availability. Used to detect a service
    // coverage gap (→ notify admin for manual assignment).
    let serviceEligibleShopCount = 0;
    // Shops that declined this booking are not offered it again.
    const { bookingAgentDecline } = require('../../models');
    const declinedOwnerIds = new Set(
        (await bookingAgentDecline.findAll({ where: { bookingId }, attributes: ['agentUserId'] }))
            .map((d) => Number(d.agentUserId))
    );
    // Shops that offer the services but have no room in this booking's slot.
    let slotFullShopCount = 0;
    let fullSlotExample = null;

    for (let shop of getShopsAndOwners) {
        // Skip shops whose owner does not offer ALL of the selected services.
        const offeredServiceIds = new Set(
            (shop.user?.agentServices || []).map((a) => Number(a.serviceId))
        );
        const offersAllServices =
            requiredServiceIds.length > 0 &&
            requiredServiceIds.every((id) => offeredServiceIds.has(id));
        if (!offersAllServices) {
            continue;
        }

        // Owner account blocked: cannot work the order.
        if (shop.user && shop.user.status === false) {
            continue;
        }

        // Shop still waiting for admin approval (or rejected): no order offers yet.
        if (shop.user && shop.user.agentApprovalStatus && shop.user.agentApprovalStatus !== 'approved') {
            console.log(
                `[broadcast] booking ${bookingId} skipping shop ${shop.id} — not approved (${shop.user.agentApprovalStatus})`
            );
            continue;
        }

        if (declinedOwnerIds.has(Number(shop.user?.id || shop.userId))) {
            console.log(
                `[broadcast] booking ${bookingId} skipping shop ${shop.id} — declined this order`
            );
            continue;
        }

        if (holdExcluded.has(Number(shop.user?.id || shop.userId))) {
            console.log(
                `[broadcast] booking ${bookingId} skipping shop ${shop.id} — marketplace hold`
            );
            continue;
        }

        if (customerExcludedShopIds.has(Number(shop.id))) {
            console.log(
                `[broadcast] booking ${bookingId} skipping shop ${shop.id} — customer excluded from shop`
            );
            continue;
        }

        serviceEligibleShopCount += 1;

        // Room in this booking's pickup and delivery slots (pickups + deliveries
        // per slot up to the shop's capacity; one per slot when capacity is off).
        const ownerId = shop.user?.id || shop.userId;
        const slotCapacity = await evaluateShopSlotCapacity(
            ownerId,
            shop.id,
            {
                collectionDate,
                collectionTimeFrom,
                collectionTimeTo,
                deliveryDate,
                deliveryTimeFrom,
                deliveryTimeTo,
            },
            { excludeBookingId: bookingId }
        );
        if (!slotCapacity.allowed) {
            slotFullShopCount += 1;
            fullSlotExample = fullSlotExample || slotCapacity.slots.find((x) => x.full) || null;
            console.log(
                `[broadcast] booking ${bookingId} skipping shop ${shop.id} — slot capacity ` +
                    `(${slotCapacity.reason}; ${slotCapacity.slots.map((x) => `${x.leg} ${x.date} ${x.from} ${x.used}/${x.limit}`).join(', ') || slotCapacity.mode})`
            );
            continue;
        }

        const shopEligible = await isShopEligibleForBroadcast(
            ownerId,
            countryCtx.countryId,
            {
                collectionDate,
                collectionTimeFrom,
                collectionTimeTo,
            }
        );
        if (shopEligible) {
            availableShops.push(shop);
        }
    }

    console.log("ðŸš€ ~ getBookingDetails ~ availableShops:", availableShops);

    if (availableShops.length > 0) {
        const bookingDetails = await booking.findOne({
            where: { id: bookingId },
            include: [
                {
                    model: users,
                    as: "customer",
                    attributes: ["id", "firstName", "lastName", "email", "phoneNum"],
                },
                {
                    model: addressDb,
                    as: "pickupAddress",
                    attributes: ["id", "streetAddress", "district", "province", "postalcode", "lat", "lng", "addressType"],
                },
                {
                    model: addressDb,
                    as: "dropOffAddress",
                    attributes: ["id", "streetAddress", "district", "province", "postalcode", "lat", "lng", "addressType"],
                    required: false,
                },
                {
                    model: billingDetails,
                    as: 'billingDetail',
                    attributes: ["total", "serviceCharge", "categoryCharge"],
                },
                {
                    model: customerSelectedService,
                    include: [
                        {
                            model: service,
                            attributes: ["id", "name", "status"],
                        },
                        {
                            model: categories,
                            attributes: ["id", "name", "status"],
                        },
                        {
                            model: subCategories,
                            attributes: ["id", "name", "status"],
                        },
                        buildRepairItemsInclude(dbModels),
                    ].filter(Boolean),
                },
                buildBookingLevelRepairItemsInclude(dbModels),
                {
                    model: zone,
                    attributes: [
                        "id",
                        "zoneMinimumAmount",
                        "serviceCharge",
                        "currencyUnitId",
                    ],
                },
            ].filter(Boolean),
        });

        console.log("ðŸš€ ~ getBookingDetails ~ bookingDetails:", bookingDetails);

        if (!bookingDetails) {
            return;
        }

        const customerService =
            bookingDetails.customerSelectedServices?.length > 0
                ? bookingDetails.customerSelectedServices
                      .filter((serviceItem) => serviceItem?.service)
                      .map((serviceItem) => ({
                    serviceId: serviceItem.service.id,
                    serviceName: serviceItem.service.name,
                    serviceStatus: serviceItem.service.status,
                    categoryId: serviceItem?.category?.id,
                    categoryName: serviceItem?.category?.name,
                    categoryStatus: serviceItem?.category?.status,
                    subCategoryId: serviceItem?.subCategory?.id,
                    subCategoryName: serviceItem?.subCategory?.name,
                    subCategoryStatus: serviceItem?.subCategory?.status,
                    items: serviceItem.items ?? null,
                    bags: serviceItem.bags ?? null,
                    serviceInstruction: serviceItem.serviceInstruction || null,
                    repairItems: (serviceItem.repairItems || []).map((ri) => {
                        const plain = ri.toJSON ? ri.toJSON() : ri;
                        return {
                            id: plain.id,
                            repairGarmentId: plain.repairGarmentId,
                            garmentName: plain.garmentName,
                            quantity: plain.quantity,
                            instruction: plain.instruction,
                            options: (plain.options || []).map((o) => ({
                                optionName: o.optionName,
                                price: o.price,
                            })),
                            images: (plain.images || []).map((img) => ({
                                imageUrl: img.imageUrl,
                            })),
                        };
                    }),
                }))
                : [];

        // const eventData = {
        //     type: 'newBookingRequest',
        //     data: {
        //         shopId: availableShops[0].id,
        //         shopName: availableShops[0]?.user?.businessInfo?.shopName,
        //         owner: availableShops[0].user.firstName + ' ' + availableShops[0].user.lastName,
        //         ownerEmail: availableShops[0].user.email,
        //         zoneId: availableShops[0].zoneId,
        //         bookingId: bookingId,
        //         customer: {
        //             firstName: bookingDetails.customer.firstName,
        //             lastName: bookingDetails.customer.lastName,
        //             email: bookingDetails.customer.email,
        //             phoneNum: bookingDetails.customer.phoneNum
        //         },
        //         orderDetails: {
        //             orderTrackId: bookingDetails.orderTrackId,
        //             collectionDate: collectionDate,
        //             collectionTimeTo: collectionTimeTo,
        //             collectionTimeFrom: collectionTimeFrom,
        //             deliveryDate: deliveryDate,
        //             deliveryTimeTo: deliveryTimeTo,
        //             deliveryTimeFrom: deliveryTimeFrom,
        //             totalAmount: bookingDetails?.billingDetail?.total,
        //             serviceCharge: bookingDetails?.zone?.serviceCharge,
        //             categoryCharge: bookingDetails?.billingDetail?.categoryCharge,
        //             upfrontAmount: bookingDetails?.zone?.zoneMinimumAmount,
        //         },
        //         customerServices: {
        //             services: customerService
        //         }
        //     }
        // };
        let notifiedCount = 0;
        const { sendNotification } = require('../../utils/notification');
        const { computeShopOrderDistances } = require('../../utils/shopOrderDistanceRank');
        const fcmPromises = [];
        const socketPromises = [];

        // Nearest shop first among eligible (slot capacity already checked above).
        const shopsWithDistance = [];
        for (const shop of availableShops) {
            const distances = await computeShopOrderDistances(
                shop.lat,
                shop.lng,
                bookingDetails.pickupAddress,
                bookingDetails.dropOffAddress
            );
            shopsWithDistance.push({ shop, ...distances });
        }
        // Same rule as the agent's list: least total trip (pickup + delivery km) first.
        const { compareNearestTrip } = require('../../utils/shopOrderDistanceRank');
        shopsWithDistance.sort(compareNearestTrip);

        for (const { shop, pickupDistanceKm, deliveryDistanceKm } of shopsWithDistance) {
            if (shop.user && shop.user.id) {
                const payload = {
                    type: "newBookingRequest",
                    data: buildNewBookingOfferPayload({
                        bookingDetails,
                        collectionDate,
                        collectionTimeTo,
                        collectionTimeFrom,
                        deliveryDate,
                        deliveryTimeTo,
                        deliveryTimeFrom,
                        timeZone: resolvedTz,
                        offeredToShopId: shop.id,
                        pickupDistanceKm,
                        deliveryDistanceKm,
                    }),
                };
                socketPromises.push(sendEvent(shop.user.id, payload));
                fcmPromises.push(
                    sendNotification(
                        shop.user.id,
                        "New Booking Request",
                        `Order ${bookingDetails.orderTrackId || bookingId} is waiting for acceptance.`,
                        { bookingId: String(bookingId), type: "newBookingRequest" }
                    ).catch((e) =>
                        console.error(`⚠️ FCM failed for agent ${shop.user.id}:`, e.message)
                    )
                );
                notifiedCount += 1;
            } else {
                console.warn(`⚠️ Skipping shop ${shop.id} - no associated user found`);
            }
        }
        // sendEvent persists missed deliveries, so await it before reporting
        // routing complete. FCM remains best-effort and non-blocking.
        await Promise.allSettled(socketPromises);
        Promise.all(fcmPromises).catch(() => {});
        console.log(
            `[new-offer] booking=${bookingId} eligible=${availableShops.length} ` +
            `recipients=${notifiedCount} held=false`
        );
        return {
            notifiedCount,
            availableShopCount: availableShops.length,
            serviceEligibleShopCount,
            slotFullShopCount,
            fullSlotExample,
            zoneShopCount: getShopsAndOwners.length,
        };
    }

    return {
        notifiedCount: 0,
        availableShopCount: 0,
        serviceEligibleShopCount,
        slotFullShopCount,
        fullSlotExample,
        zoneShopCount: getShopsAndOwners.length,
    };
}

/**
 * Phase-1: Notify only the preferred shop agent.
 * Returns true if notification was sent, false otherwise.
 */
async function notifyPreferredShopOnly(bookingId, preferredShop, bookingDetails, collectionDate, collectionTimeTo, collectionTimeFrom, deliveryDate, deliveryTimeTo, deliveryTimeFrom, timeZone, windowMins) {
    try {
        const { sendNotification } = require('../../utils/notification');
        const ownerId = preferredShop.user?.id || preferredShop.userId;
        if (!ownerId) return false;

        const { computeShopOrderDistances } = require('../../utils/shopOrderDistanceRank');
        const { pickupDistanceKm, deliveryDistanceKm } = await computeShopOrderDistances(
            preferredShop.lat,
            preferredShop.lng,
            bookingDetails.pickupAddress,
            bookingDetails.dropOffAddress
        );

        const eventData = {
            type: 'newBookingRequest',
            data: buildNewBookingOfferPayload({
                bookingDetails,
                collectionDate,
                collectionTimeTo,
                collectionTimeFrom,
                deliveryDate,
                deliveryTimeTo,
                deliveryTimeFrom,
                timeZone,
                offeredToShopId: preferredShop.id,
                pickupDistanceKm,
                deliveryDistanceKm,
                isPreferredShopOffer: true,
            }),
        };

        await sendEvent(ownerId, eventData);
        sendNotification(
            ownerId,
            'New Booking Request (Preferred)',
            `A returning customer placed order ${bookingDetails.orderTrackId || bookingId}. You have ${windowMins} minutes to accept.`,
            { bookingId: String(bookingId), type: 'newBookingRequest' }
        ).catch((e) => console.error(`⚠️ FCM failed for preferred agent ${ownerId}:`, e.message));

        console.log(`[preferredShop] booking ${bookingId} → phase-1 notify agent ${ownerId} (shop ${preferredShop.id}), window=${windowMins}m`);
        return true;
    } catch (err) {
        console.error('[notifyPreferredShopOnly] error:', err?.message || err);
        return false;
    }
}

/**
 * Tell admins once (per booking, per day) that a booking reached no shop, with
 * the real reason: no shop offers the services, every shop is full for its
 * slot, or no shop could take it (declined / on hold / excluded / closed).
 * Used by phase 2, held release and the post-decline broadcast.
 */
async function alertAdminNoShopOnce(bookingId, zoneId, result = {}) {
    try {
        const redis = require('../../redis/redis');
        if (redis?.isReady) {
            const first = await redis.set(`admin-alert:no-shop:${bookingId}`, '1', { NX: true, EX: 24 * 60 * 60 });
            if (first !== 'OK') return false;
        }
    } catch (_) {
        /* no Redis: still alert */
    }
    if ((result.zoneShopCount || 0) > 0 && (result.serviceEligibleShopCount || 0) === 0) {
        await notifyAdminNoEligibleAgent(bookingId, zoneId);
    } else if ((result.slotFullShopCount || 0) > 0) {
        await notifyAdminSlotsFull(bookingId, zoneId, result);
    } else {
        try {
            const { sendNotificationToAdmin } = require("../Agent/notificationService");
            const row = await booking.findOne({ where: { id: bookingId }, attributes: ["id", "orderTrackId"] });
            await sendNotificationToAdmin(
                "Order needs manual assignment",
                `Order #${row?.orderTrackId || bookingId}: no shop can take it right now (shops declined, are on hold, closed, or the customer is excluded). Please assign it manually.`,
                {
                    bookingId: Number(bookingId),
                    zoneId: zoneId != null ? Number(zoneId) : null,
                    type: "no_shop_available",
                    alertType: "no_eligible_agent",
                }
            );
        } catch (err) {
            console.error(`[routing] admin alert failed for booking ${bookingId}:`, err?.message || err);
        }
    }
    return true;
}

/**
 * (Re)route a booking that is still waiting for a shop (status 1, no shop):
 * the customer's preferred shop (admin assignment, else last completed shop)
 * gets the head-start window; otherwise every eligible shop is offered it.
 * Used when a held booking is released and when an admin moves the customer.
 * Visibility fields (agentBroadcastHeld / agentVisibleAt / orderExpireTime)
 * are the caller's job.
 *
 * @returns {Promise<{ mode: 'preferred'|'broadcast'|'none', notifiedCount: number,
 *   serviceEligibleShopCount?: number, slotFullShopCount?: number, zoneShopCount?: number }>}
 */
async function routePendingBooking(bookingId) {
    const row = await booking.findOne({
        where: { id: bookingId, bookingStatusId: 1, laundryShopId: null },
        attributes: [
            'id', 'customerId', 'zoneId',
            'collectionDate', 'collectionTimeFrom', 'collectionTimeTo',
            'deliveryDate', 'deliveryTimeFrom', 'deliveryTimeTo',
        ],
    });
    if (!row) return { mode: 'none', notifiedCount: 0 };

    const services = (
        await customerSelectedService.findAll({ where: { bookingId }, attributes: ['serviceId'] })
    ).map((s) => ({ serviceId: s.serviceId }));
    const { getCountryContextFromZoneId } = require('../../utils/countryTimeZone');
    const tz = (await getCountryContextFromZoneId(row.zoneId)).ianaTimeZone;

    const runtimeSettings = require('../Admin/runtimeSettingsService');
    const { resolvePreferredShop, SKIP_REASONS } = require('../preferredShopResolver');
    const preferredEnabled = await runtimeSettings.getBoolean('preferredShopEnabled');
    const windowMins = preferredEnabled ? await runtimeSettings.getInteger('preferredShopWindowMinutes') : 0;
    const preferred = preferredEnabled
        ? await resolvePreferredShop({
              customerId: row.customerId,
              zoneId: row.zoneId,
              services,
              collectionDate: row.collectionDate,
              collectionTimeFrom: row.collectionTimeFrom,
              collectionTimeTo: row.collectionTimeTo,
              deliveryDate: row.deliveryDate,
              deliveryTimeFrom: row.deliveryTimeFrom,
              deliveryTimeTo: row.deliveryTimeTo,
              excludeBookingId: row.id,
          })
        : { shop: null, skipReason: SKIP_REASONS.DISABLED };

    if (preferred.shop) {
        await booking.update(
            {
                preferredShopAgentId: preferred.shop.user.id,
                preferredShopExpiresAt: new Date(Date.now() + windowMins * 60 * 1000),
                preferredShopBroadcastDone: false,
                preferredShopSkipReason: null,
            },
            { where: { id: bookingId } }
        );
        const details = await booking.findOne({
            where: { id: bookingId },
            include: [
                { model: users, as: 'customer', attributes: ['id', 'firstName', 'lastName', 'email', 'phoneNum', 'userTypeId', 'image'] },
                { model: addressDb, as: 'pickupAddress', attributes: ['id', 'streetAddress', 'district', 'province', 'postalcode', 'lat', 'lng', 'addressType'] },
                { model: addressDb, as: 'dropOffAddress', required: false, attributes: ['id', 'streetAddress', 'district', 'province', 'postalcode', 'lat', 'lng', 'addressType'] },
                { model: billingDetails, as: 'billingDetail', attributes: ['total', 'serviceCharge', 'categoryCharge'] },
                { model: zone, attributes: ['id', 'zoneMinimumAmount', 'serviceCharge', 'currencyUnitId'] },
            ],
        });
        const sent = details
            ? await notifyPreferredShopOnly(
                  bookingId, preferred.shop, details,
                  row.collectionDate, row.collectionTimeTo, row.collectionTimeFrom,
                  row.deliveryDate, row.deliveryTimeTo, row.deliveryTimeFrom,
                  tz, windowMins
              )
            : false;
        if (sent) {
            console.log(`[routing] booking ${bookingId} → preferred shop ${preferred.shop.id} (owner ${preferred.shop.user.id}) for ${windowMins}m`);
            return { mode: 'preferred', notifiedCount: 1 };
        }
    }

    await booking.update(
        {
            preferredShopAgentId: null,
            preferredShopExpiresAt: null,
            preferredShopBroadcastDone: true,
            preferredShopSkipReason: preferred.shop ? 'notify_failed' : preferred.skipReason || null,
        },
        { where: { id: bookingId } }
    );
    const result = await bookingEventSentCheckTheShops(
        bookingId, row.zoneId,
        row.collectionDate, row.collectionTimeTo, row.collectionTimeFrom,
        row.deliveryDate, row.deliveryTimeTo, row.deliveryTimeFrom,
        services
    );
    return { mode: 'broadcast', ...result };
}

/**
 * Notify admins when every shop that could do the order has no room left in its
 * pickup / delivery slot. The booking stays held and is offered again by itself
 * when a slot frees up (bookingHeldReleaseService); the admin can also assign it.
 */
async function notifyAdminSlotsFull(bookingId, zoneId, { slotFullShopCount, fullSlotExample } = {}) {
    try {
        const { sendNotificationToAdmin } = require("../Agent/notificationService");
        const { formatSlotDay } = require("../../utils/shopSlotCapacity");
        const bookingRecord = await booking.findOne({
            where: { id: bookingId },
            attributes: ["id", "orderTrackId"],
        });
        const orderLabel = bookingRecord?.orderTrackId || String(bookingId);
        const slotText = fullSlotExample
            ? ` (${fullSlotExample.leg === "delivery" ? "delivery" : "pickup"} ${formatSlotDay(fullSlotExample.date)} ${fullSlotExample.from}–${fullSlotExample.to})`
            : "";
        await sendNotificationToAdmin(
            "Order needs manual assignment",
            `Order #${orderLabel}: all ${slotFullShopCount || ""} shops that offer these services are full for its slot${slotText}. ` +
                "It will be offered again when a slot frees up, or you can assign it manually.",
            {
                bookingId: Number(bookingId),
                zoneId: zoneId != null ? Number(zoneId) : null,
                type: "no_shop_capacity_in_slot",
                alertType: "no_eligible_agent",
            }
        );
        console.log(
            `[createBooking] admin notified — every eligible shop full for booking ${bookingId} (zone ${zoneId})`
        );
    } catch (err) {
        console.error(
            `[createBooking] failed to notify admin (slots full) for booking ${bookingId}:`,
            err?.message || err
        );
    }
}

/**
 * Notify admins when no agent in the zone offers all of the customer's selected
 * services, so the booking can be manually assigned. Best-effort / non-blocking.
 */
async function notifyAdminNoEligibleAgent(bookingId, zoneId) {
    try {
        const { sendNotificationToAdmin } = require("../Agent/notificationService");
        const bookingRecord = await booking.findOne({
            where: { id: bookingId },
            attributes: ["id", "orderTrackId"],
        });
        const orderLabel = bookingRecord?.orderTrackId || String(bookingId);
        await sendNotificationToAdmin(
            "Order needs manual assignment",
            `Order #${orderLabel} has no agent in its zone that offers all selected services. Please assign it manually.`,
            {
                bookingId: Number(bookingId),
                zoneId: zoneId != null ? Number(zoneId) : null,
                type: "no_eligible_agent_for_services",
                alertType: "no_eligible_agent",
            }
        );
        console.log(
            `[createBooking] admin notified — no service-eligible agent for booking ${bookingId} (zone ${zoneId})`
        );
    } catch (err) {
        console.error(
            `[createBooking] failed to notify admin for booking ${bookingId}:`,
            err?.message || err
        );
    }
}

function normalizeSelectedServiceAddOn(addOn) {
    const plain = addOn?.toJSON ? addOn.toJSON() : addOn || {};
    const unitPrice =
        parseFloat(plain.price ?? plain.addOnService?.price) || 0;
    const items =
        parseInt(plain.items, 10) > 0 ? parseInt(plain.items, 10) : 1;

    const instructions =
        plain.instructions != null && String(plain.instructions).trim() !== ""
            ? String(plain.instructions).trim()
            : plain.instruction != null && String(plain.instruction).trim() !== ""
              ? String(plain.instruction).trim()
              : null;

    return {
        id: plain.id,
        addOnServiceId: plain.addOnServiceId,
        price: plain.price,
        items,
        instructions,
        lineTotal: parseFloat((unitPrice * items).toFixed(2)),
        addOnService: plain.addOnService || null,
    };
}

function buildSelectedServiceLineKey(serviceItem) {
    return `${serviceItem?.serviceId ?? ""}:${serviceItem?.categoryId ?? ""}:${serviceItem?.subCategoryId ?? ""}`;
}

function extractProofNote(proofs, deliveryType) {
    if (!Array.isArray(proofs)) return null;
    const match = proofs.find(
        (proof) =>
            proof?.deliveryType === deliveryType &&
            proof?.note != null &&
            String(proof.note).trim() !== ""
    );
    return match ? String(match.note).trim() : null;
}

async function hydrateBookingSelectedServiceAddOns(bookingId, selectedServices) {
    if (!Array.isArray(selectedServices) || selectedServices.length === 0) {
        return selectedServices;
    }

    const normalizedBookingId = parseInt(bookingId, 10);
    const activeServiceRows = await customerSelectedService.findAll({
        where: {
            bookingId: normalizedBookingId,
            status: { [Op.in]: [true, 1] },
        },
        attributes: ["id", "serviceId", "categoryId", "subCategoryId"],
        raw: true,
    });

    const lineIdByCompositeKey = {};
    const allServiceLineIds = [];

    for (const row of activeServiceRows) {
        allServiceLineIds.push(row.id);
        lineIdByCompositeKey[buildSelectedServiceLineKey(row)] = row.id;
    }

    const addOnsByServiceId = {};

    if (allServiceLineIds.length > 0) {
        const addOnRows = await customerSelectedServiceAddOn.findAll({
            where: {
                customerSelectedServiceId: { [Op.in]: allServiceLineIds },
            },
            attributes: [
                "id",
                "customerSelectedServiceId",
                "addOnServiceId",
                "price",
                "items",
                "instructions",
            ],
            include: [
                {
                    model: addOnServices,
                    as: "addOnService",
                    attributes: ["id", "name", "price"],
                    required: false,
                },
            ],
            order: [["id", "ASC"]],
        });

        for (const row of addOnRows) {
            const plain = row.toJSON ? row.toJSON() : row;
            const key = Number(plain.customerSelectedServiceId);
            if (!addOnsByServiceId[key]) {
                addOnsByServiceId[key] = [];
            }
            addOnsByServiceId[key].push(normalizeSelectedServiceAddOn(plain));
        }
    }

    return selectedServices.map((serviceItem) => {
        const resolvedLineId =
            serviceItem.id ??
            lineIdByCompositeKey[buildSelectedServiceLineKey(serviceItem)] ??
            null;
        const resolvedLineIdNum =
            resolvedLineId != null ? Number(resolvedLineId) : null;

        const hydratedAddOns =
            resolvedLineIdNum != null
                ? addOnsByServiceId[resolvedLineIdNum]
                : null;
        const addOnsSource =
            hydratedAddOns && hydratedAddOns.length > 0
                ? hydratedAddOns
                : Array.isArray(serviceItem.addOns)
                  ? serviceItem.addOns
                  : [];

        return {
            ...serviceItem,
            ...(resolvedLineIdNum != null ? { id: resolvedLineIdNum } : {}),
            addOns: addOnsSource.map(normalizeSelectedServiceAddOn),
        };
    });
}

/**
 * Policy fees are in the policy's own currency when it names one, else in the booking
 * zone's (`zoneCurrencyCode`) — the same rule the fee services apply when charging.
 */
function mapCancellationPolicyResponse(cancellationPolicyRaw, zoneCurrencyCode) {
    if (!cancellationPolicyRaw?.cancellationConfig) return null;
    const config = cancellationPolicyRaw.cancellationConfig;
    return {
        id: cancellationPolicyRaw.id,
        name: cancellationPolicyRaw.name,
        description: cancellationPolicyRaw.description || null,
        freeCancellationWindowMinutes: config.prePickupFreeChargeWindowMinutes ?? null,
        firstCancellationFree: config.prePickupFirstCancellationLeniency ?? false,
        prePickupChargeAmount: config.prePickupAbsoluteAmount ?? null,
        prePickupChargeCurrency: config.prePickupAbsoluteCurrency || zoneCurrencyCode || null,
        prePickupChargePercentage: config.prePickupPercentage ?? null,
        unprocessedChargeAmount: config.unprocessedAbsoluteAmount ?? null,
        unprocessedChargeCurrency: config.unprocessedAbsoluteCurrency || zoneCurrencyCode || null,
        // Canonical unprocessed % (of prepaid). Legacy unprocessedPercentage mapped only as fallback display.
        unprocessedChargePercentage:
            (config.unprocessedOrderValuePercentage != null &&
            Number(config.unprocessedOrderValuePercentage) > 0
                ? config.unprocessedOrderValuePercentage
                : config.unprocessedPercentage) ?? null,
        unprocessedAfterPickupMinutes: config.unprocessedAfterPickupMinutes ?? null,
        unprocessedOrderValuePercentage: config.unprocessedOrderValuePercentage ?? null,
        allowCancelUnprocessed: config.allowCancelUnprocessed ?? true,
        courtesyWindowDays: config.courtesyWindowDays ?? null,
        courtesyCount: config.courtesyCount ?? null,
        courtesyCapAmount: config.courtesyCapAmount ?? null,
        customerLeniencyEnabled: config.customerLeniencyEnabled ?? true,
    };
}

/** See mapCancellationPolicyResponse for the currency rule. */
function mapNoShowPolicyResponse(noShowPolicyRaw, zoneCurrencyCode) {
    if (!noShowPolicyRaw?.noShowConfig) return null;
    const config = noShowPolicyRaw.noShowConfig;
    return {
        id: noShowPolicyRaw.id,
        name: noShowPolicyRaw.name,
        description: noShowPolicyRaw.description || null,
        enableForPickup: config.enableForPickup ?? true,
        enableForDelivery: config.enableForDelivery ?? true,
        feeType: config.feeType ?? null,
        currency: config.currency || zoneCurrencyCode || null,
        pickupNoShowFee: config.pickupNoShowFee ?? null,
        deliveryNoShowFee: config.deliveryNoShowFee ?? null,
        // Never charged: sent empty so the app shows no storage fee (kept for older app versions).
        storageFeePerDay: null,
        percentageFee: config.percentageFee ?? null,
        graceMinutesOnSite: config.graceMinutesOnSite ?? null,
        driverLateSLA: config.driverLateSLA ?? null,
        arrivalRadiusMeters: config.arrivalRadiusMeters ?? 100,
        autoForgiveFirstNoShow: config.autoForgiveFirstNoShow ?? true,
        autoForgiveCount: config.autoForgiveCount ?? null,
        autoForgivePeriod: config.autoForgivePeriod ?? null,
        requirePaymentAfterCap: config.requirePaymentAfterCap ?? true,
        perCustomerCap: config.perCustomerCap ?? null,
        capWindowDays: config.capWindowDays ?? null,
        // Waivers are not applied anywhere: sent empty (kept for older app versions).
        absoluteWaiverAmount: null,
        percentageWaiverAmount: null,
    };
}

function resolveCancellationPhase(bookingStatusId) {
    const statusId = Number(bookingStatusId);

    if (statusId === 19) {
        return {
            phase: 'cancelled',
            label: 'Cancelled',
            canCancel: false,
            cancelBlockedReason: 'This booking has already been cancelled',
        };
    }
    if ([16, 17].includes(statusId)) {
        return {
            phase: 'completed',
            label: 'Completed',
            canCancel: false,
            cancelBlockedReason: 'Cannot cancel completed bookings',
        };
    }
    if (statusId === 11) {
        return {
            phase: 'processing',
            label: 'Processing at facility',
            canCancel: false,
            cancelBlockedReason: 'Your items are already being cleaned, so this order can no longer be cancelled.',
        };
    }
    if (statusId === 10) {
        return {
            phase: 'invoiced',
            label: 'Invoice generated',
            canCancel: false,
            cancelBlockedReason: 'Cannot cancel booking. Invoice has already been generated',
        };
    }
    if (statusId >= 12) {
        return {
            phase: 'post_invoice',
            label: 'Post-invoice / delivery stage',
            canCancel: false,
            cancelBlockedReason: 'Cannot cancel booking at this stage',
        };
    }
    if ([1, 2, 3].includes(statusId)) {
        return {
            phase: 'pre_pickup',
            label: 'Pre-pickup',
            canCancel: true,
            cancelBlockedReason: null,
        };
    }
    if ([4, 5, 6, 7, 8, 9].includes(statusId)) {
        return {
            phase: 'unprocessed',
            label: 'Unprocessed (picked up, before invoice)',
            canCancel: true,
            cancelBlockedReason: null,
        };
    }

    return {
        phase: 'unknown',
        label: 'Unknown',
        canCancel: false,
        cancelBlockedReason: 'Cannot cancel booking at this stage',
    };
}

function mapCustomerAttemptRow(attemptRow) {
    if (!attemptRow) return null;
    return {
        id: attemptRow.id,
        attemptType: attemptRow.attemptType,
        attemptNumber: attemptRow.attemptNumber,
        status: attemptRow.status,
        feeAmount: parseFloat(attemptRow.feeAmount) || 0,
        feeCurrency: attemptRow.feeCurrency || null,
        feeWaived: Boolean(attemptRow.feeWaived),
        feeWaiveReason: attemptRow.feeWaiveReason || null,
        unattendedMethod: attemptRow.unattendedMethod || null,
        failureReason: attemptRow.failureReason || null,
        driverLateMinutes: attemptRow.driverLateMinutes ?? null,
        arrivedAt: attemptRow.arrivedAt || null,
        completedAt: attemptRow.completedAt || null,
        failedAt: attemptRow.failedAt || null,
    };
}

const { POST_PICKUP_RESCHEDULE_STATUS_IDS, activeTrip } = require('../../utils/reschedulePhase');

/** Statuses a customer may reschedule from (same rules as rescheduleBookingService). */
const RESCHEDULE_BLOCKED_STATUS_IDS = [16, 17, 19];

/**
 * What a reschedule would cost right now, shown before the customer confirms, plus the
 * reschedule fees already on this order. Never throws: the order page must still load.
 */
async function buildCustomerRescheduleSummary(bookingPlain) {
    const statusId = Number(bookingPlain.bookingStatusId);
    const canReschedule = !RESCHEDULE_BLOCKED_STATUS_IDS.includes(statusId);
    // The driver is out to collect: the collection can move too, for a fee (`moveCollection`).
    // Apps from before that only move the delivery here, which is free.
    const trip = canReschedule ? activeTrip(statusId) : null;
    const collecting = trip?.leg === 'pickup';
    const deliveryOnly = canReschedule && (collecting || POST_PICKUP_RESCHEDULE_STATUS_IDS.includes(statusId));
    let moveCollection = null;
    let feePreview = null;
    let feesOnOrder = 0;
    let earliestDelivery = null;
    try {
        if (deliveryOnly) {
            const lines = await dbModels.customerSelectedService.findAll({
                where: { bookingId: bookingPlain.id, status: true },
                attributes: ['serviceId'],
                raw: true,
            });
            earliestDelivery = await earliestDeliveryDate(
                dbModels.service,
                lines.map((l) => l.serviceId),
                bookingPlain.collectionDate
            );
        }
        const rows = await dbModels.bookingReschedule.findAll({
            where: { bookingId: bookingPlain.id },
            attributes: ['charge'],
        });
        feesOnOrder = rows.reduce((sum, r) => sum + (parseFloat(r.charge) || 0), 0);
        if (canReschedule) {
            // Lazy require: rescheduleBookingService pulls in socket/stripe helpers.
            const rescheduleBookingService = require('./rescheduleBookingService');
            const { snapshotPolicy } = require('../../utils/bookingPolicyAttach');
            const activePolicy =
                snapshotPolicy(bookingPlain, 'reschedule') ||
                (await rescheduleBookingService.getActiveReschedulePolicy(bookingPlain.zoneId));
            feePreview = await rescheduleBookingService.calculateRescheduleFee(
                bookingPlain,
                activePolicy,
                bookingPlain.customerId,
                { deliveryOnly }
            );
            if (collecting) {
                moveCollection = {
                    atDoor: trip.atDoor,
                    feePreview: await rescheduleBookingService.calculateRescheduleFee(
                        bookingPlain,
                        activePolicy,
                        bookingPlain.customerId
                    ),
                };
            }
        }
    } catch (err) {
        console.error(`[reschedule] fee preview for booking ${bookingPlain.id} failed:`, err.message);
    }
    return {
        canReschedule,
        // Collection already happened: only the delivery slot can move.
        deliveryOnly,
        // Set while the driver is out to collect: moving the collection, and its fee.
        moveCollection,
        // A driver is out for this order now: { leg, atDoor }.
        driverOut: trip ? { leg: trip.leg, atDoor: trip.atDoor } : null,
        // The items are not ready before this day (the services' turnaround).
        earliestDeliveryDate: earliestDelivery,
        feePreview,
        feesOnOrder: Math.round(feesOnOrder * 100) / 100,
    };
}

async function buildCustomerBookingPolicySummaries(bookingPlain) {
    let cancellationPolicyRaw = bookingPlain.cancellationPolicyBookings;
    if (!cancellationPolicyRaw?.cancellationConfig) {
        cancellationPolicyRaw = await cancelBookingService.resolveCancellationPolicy(
            bookingPlain
        );
    }

    let noShowPolicyRaw = bookingPlain.noShowPolicyBookings;
    if (!noShowPolicyRaw?.noShowConfig) {
        noShowPolicyRaw = await resolveNoShowPolicyForBooking({
            noShowPolicyId: bookingPlain.noShowPolicyId,
            zoneId: bookingPlain.zoneId,
        });
    }

    const bookingCurrencyCode = (await zoneCurrency(bookingPlain.zoneId)).currencyCode;
    const cancellationPolicy = mapCancellationPolicyResponse(cancellationPolicyRaw, bookingCurrencyCode);
    const noShowPolicy = mapNoShowPolicyResponse(noShowPolicyRaw, bookingCurrencyCode);
    const phase = resolveCancellationPhase(bookingPlain.bookingStatusId);

    let feePreview = null;
    if (phase.canCancel) {
        const config = cancellationPolicyRaw?.cancellationConfig;
        if (
            phase.phase === 'unprocessed' &&
            config &&
            config.allowCancelUnprocessed === false
        ) {
            phase.canCancel = false;
            phase.cancelBlockedReason =
                'Cancellation is not allowed at this stage according to the policy';
        } else {
            const feeBaseAmount =
                cancelBookingService.resolvePrepaidChargedAmount(bookingPlain);
            const prepaidCharged = bookingPlain.paymentConfirmed ? feeBaseAmount : 0;
            feePreview = await cancelBookingService.calculateCancellationCharge(
                bookingPlain,
                cancellationPolicyRaw,
                bookingPlain.customerId,
                prepaidCharged,
                feeBaseAmount
            );
            // `refundAmount` is everything that comes back; this says how (card / credit).
            feePreview.refundSplit = cancelBookingService.splitCancelMoney({
                booking: bookingPlain,
                fee: feePreview.cancellationCharge,
            });
        }
    }

    const pickupFeePreview = noShowPolicyRaw
        ? await noShowEnforcementService.calculateNoShowFee({
              bookingData: bookingPlain,
              attemptType: 'pickup',
              driverLateMinutes: 0,
              policyRecord: noShowPolicyRaw,
          })
        : null;

    const deliveryFeePreview = noShowPolicyRaw
        ? await noShowEnforcementService.calculateNoShowFee({
              bookingData: bookingPlain,
              attemptType: 'delivery',
              driverLateMinutes: 0,
              policyRecord: noShowPolicyRaw,
          })
        : null;

    const attemptRows = Array.isArray(bookingPlain.attempts) ? bookingPlain.attempts : [];
    const maxPickupAttempts = bookingPlain.maxPickupAttempts ?? 3;
    const pickupAttemptCount = bookingPlain.pickupAttemptCount ?? 0;
    const deliveryAttemptCount = bookingPlain.deliveryAttemptCount ?? 0;

    const cancellationSummary = {
        phase: phase.phase,
        phaseLabel: phase.label,
        canCancel: phase.canCancel,
        cancelBlockedReason: phase.cancelBlockedReason,
        policy: cancellationPolicy,
        policySource: bookingPlain.cancellationPolicyId ? 'snapshotted' : 'active',
        feePreview,
    };

    const noShowSummary = {
        policy: noShowPolicy,
        policySource: bookingPlain.noShowPolicyId ? 'snapshotted' : 'active',
        pickupAttemptCount,
        deliveryAttemptCount,
        maxPickupAttempts,
        remainingPickupAttempts: Math.max(0, maxPickupAttempts - pickupAttemptCount),
        noShowFeeAccrued: parseFloat(bookingPlain.noShowFeeAccrued) || 0,
        feePreview: {
            pickup: pickupFeePreview,
            delivery: deliveryFeePreview,
        },
        attempts: attemptRows.map(mapCustomerAttemptRow).filter(Boolean),
    };

    const rescheduleSummary = await buildCustomerRescheduleSummary(bookingPlain);

    return {
        cancellationPolicy,
        noShowPolicy,
        cancellationSummary,
        noShowSummary,
        rescheduleSummary,
        orderStatusContext: {
            bookingStatusId: bookingPlain.bookingStatusId,
            title: bookingPlain.bookingStatus?.title || null,
            description: bookingPlain.bookingStatus?.description || null,
            cancellationPhase: phase.phase,
            cancellationPhaseLabel: phase.label,
        },
    };
}

/**
 * Customer Order Service
 * Handles all customer order related business logic
 */
class CustomerOrderService {
    _getDatePart(dateValue, fieldName) {
        if (typeof dateValue === 'string' && dateValue.length >= 10) {
            return dateValue.slice(0, 10);
        }

        if (dateValue instanceof Date && !Number.isNaN(dateValue.getTime())) {
            const year = dateValue.getFullYear();
            const month = String(dateValue.getMonth() + 1).padStart(2, '0');
            const day = String(dateValue.getDate()).padStart(2, '0');
            return `${year}-${month}-${day}`;
        }

        throw new ValidationError(`${fieldName} must be a valid date`);
    }

    /**
     * Dedicated repair/alteration catalog (garments + repair options).
     * Not wash categories / subcategories / add-ons.
     */
    async getRepairCatalog(serviceId, data = {}) {
        let zoneId = data.zoneId ? Number(data.zoneId) : null;
        if (!zoneId && data.lat != null && data.lng != null) {
            const matched = await findZones(Number(data.lat), Number(data.lng));
            zoneId = matched?.[0]?.id || null;
        }
        return repairCatalogService.getCatalogForCustomer(serviceId, { zoneId });
    }

    /**
     * Persist customer repair selections on dedicated repair booking tables.
     * Keeps the single CSS placeholder row for the repairing service.
     */
    async _persistRepairItemsForBooking({
        bookingId,
        serviceCreate,
        repairItems,
        selectedServiceIds,
    }) {
        const linesByService = new Map();
        for (const raw of repairItems) {
            const sid = Number(raw.serviceId);
            if (!sid) continue;
            linesByService.set(sid, (linesByService.get(sid) || 0) + 1);
        }
        const qtyByService = new Map();

        for (const raw of repairItems) {
            const serviceId = Number(raw.serviceId);
            const repairGarmentId = Number(raw.repairGarmentId);
            const repairOptionIds = Array.isArray(raw.repairOptionIds)
                ? [...new Set(raw.repairOptionIds.map((id) => Number(id)).filter(Boolean))]
                : [];
            const imageUrls = Array.isArray(raw.imageUrls)
                ? raw.imageUrls
                      .map((u) => String(u || '').trim())
                      .filter(Boolean)
                      .slice(0, 5)
                : [];
            const instruction =
                raw.instruction != null ? String(raw.instruction).trim() : '';
            let quantity = Math.max(1, Number(raw.quantity) || 1);

            if (!serviceId || !selectedServiceIds.includes(serviceId)) {
                throw new ValidationError(
                    `repairItems serviceId ${raw.serviceId} is not part of selected services`
                );
            }
            if (!repairGarmentId) {
                throw new ValidationError('Each repair item requires repairGarmentId');
            }
            if (repairOptionIds.length === 0) {
                throw new ValidationError(
                    'Each repair item requires at least one repairOptionId'
                );
            }

            const garment = await repairGarment.findOne({
                where: { id: repairGarmentId, status: true },
                include: [
                    {
                        model: repairOption,
                        as: 'options',
                        attributes: ['id', 'name', 'price', 'status'],
                        through: { attributes: [] },
                    },
                ],
            });
            if (!garment) {
                throw new ValidationError(
                    `Repair garment ${repairGarmentId} was not found`
                );
            }

            const allowed = new Map(
                (garment.options || [])
                    .filter((o) => o.status !== false)
                    .map((o) => [Number(o.id), o])
            );
            for (const optionId of repairOptionIds) {
                if (!allowed.has(optionId)) {
                    throw new ValidationError(
                        `Repair option ${optionId} is not available for garment ${garment.name}`
                    );
                }
            }

            const cssRow =
                serviceCreate.find((s) => Number(s.serviceId) === serviceId) || null;

            // One garment + card item count (e.g. 6 shirts, same hem) must
            // land on the repair row, not stay as a CSS-only items=6.
            if ((linesByService.get(serviceId) || 0) === 1) {
                const cssItems = Number(cssRow?.items) || 0;
                if (cssItems > quantity) quantity = cssItems;
            }

            const itemRow = await customerSelectedRepairItem.create({
                bookingId,
                customerSelectedServiceId: cssRow?.id || null,
                serviceId,
                repairGarmentId,
                garmentName: garment.name,
                quantity,
                instruction: instruction || null,
            });
            qtyByService.set(
                serviceId,
                (qtyByService.get(serviceId) || 0) + quantity
            );

            let repairZoneId = null;
            try {
                const bookingRow = await booking.findByPk(bookingId, {
                    attributes: ["id", "zoneId"],
                });
                repairZoneId = bookingRow?.zoneId || null;
            } catch (_) {
                repairZoneId = null;
            }

            const optionRows = [];
            for (const optionId of repairOptionIds) {
                const opt = allowed.get(optionId);
                let price = Number(opt.price) || 0;
                try {
                    const resolved = await zoneCatalogService.resolvePrice(repairZoneId, {
                        repairOptionId: optionId,
                    });
                    price = resolved.price;
                } catch (_) {
                    /* master price */
                }
                optionRows.push({
                    customerSelectedRepairItemId: itemRow.id,
                    repairOptionId: optionId,
                    optionName: opt.name,
                    price,
                });
            }
            await customerSelectedRepairItemOption.bulkCreate(optionRows);

            if (imageUrls.length > 0) {
                await customerSelectedRepairItemImage.bulkCreate(
                    imageUrls.map((imageUrl, index) => ({
                        customerSelectedRepairItemId: itemRow.id,
                        imageUrl,
                        sortOrder: index + 1,
                    }))
                );
            }
        }

        for (const css of serviceCreate) {
            const sid = Number(css.serviceId);
            const sum = qtyByService.get(sid);
            if (!sum) continue;
            if (Number(css.items) !== sum) {
                await css.update({ items: sum });
            }
        }

        return serviceCreate;
    }

    _getTimePart(timeValue, fieldName) {
        if (typeof timeValue !== 'string') {
            throw new ValidationError(`${fieldName} must be a valid time`);
        }

        const trimmed = timeValue.trim();
        const validTime = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;
        if (!validTime.test(trimmed)) {
            throw new ValidationError(`${fieldName} must be in HH:mm or HH:mm:ss format`);
        }

        return trimmed.length === 5 ? `${trimmed}:00` : trimmed;
    }

    /**
     * Wall-clock date/time for status stamps, in the booking's operational
     * zone (never a client-sent zone).
     * @param {string} operationalTimeZone
     */
    _getWallClockDateTime(operationalTimeZone) {
        const { date, time, timeZone } = wallClockNow(operationalTimeZone);
        return { date, time, resolvedTimeZone: timeZone };
    }

    /**
     * Create Booking
     * @param {Object} data - Booking data
     * @param {string} data.collectionDate - Collection date
     * @param {string} data.collectionTimeFrom - Collection time from
     * @param {string} data.collectionTimeTo - Collection time to
     * @param {string} data.driverInstruction - Driver instruction
     * @param {string} data.frequency - Frequency
     * @param {string} data.deliveryDate - Delivery date
     * @param {string} data.deliveryTimeFrom - Delivery time from
     * @param {string} data.deliveryTimeTo - Delivery time to
     * @param {Object} data.pickUpAddress - Pick up address
     * @param {Object} data.dropOffAddress - Drop off address
     * @param {boolean} data.addNewAddress - Add new address flag
     * @param {boolean} data.addNewDropOffAddress - Add new drop off address flag
     * @param {boolean} data.dropOffSamePickUp - Drop off same as pick up flag
     * @param {number} data.dropOffAddressId - Drop off address ID
     * @param {number} data.pickUpAddressId - Pick up address ID
     * @param {Array} data.services - Services array
     * @param {number} data.totalItems - Total items
     * @param {number} data.addressId - Address ID
     * @param {string} data.driverInstructionOptions - Driver instruction options
     * @param {string} data.driverInstructionOptions1 - Driver instruction options 1
     * @param {Array} data.preferencesArray - Preferences array with {preferenceTypeId, preferenceValueId, serviceId?}
     * @param {string} data.setupIntentId - Setup Intent ID (from frontend after confirmation)
     * @param {string} data.paymentMethodId - Payment Method ID (from frontend after confirmation)
     * @param {string} data.stripeCustomerId - Stripe customer ID
     * @param {number} userId - User ID
     * @returns {Object} Booking creation result
     * 
     * NOTE: Both setupIntentId and paymentMethodId are saved.
     * For card bookings an authorization hold (manual-capture PaymentIntent) is
     * created at booking for upfront + service fee + tip. Capture happens at Status 4.
     *
     * Runs one at a time per customer (Redis lock) and returns the booking already
     * made, in the same shape as a new one, for a double tap / retry / parallel
     * request: same setupIntentId, same Idempotency-Key, or the same order
     * (pickup date + slot + address + services) placed in the last 2 minutes.
     */
    async createBooking(data, userId, options = {}) {
        const idempotencyKey = options.idempotencyKey ? String(options.idempotencyKey).trim() : null;
        return withCustomerBookingLock(userId, async () => {
            const existing = await this._findDuplicateBooking(data, userId, idempotencyKey);
            if (existing) {
                console.warn(
                    `[createBooking] user ${userId}: duplicate request, returning booking ${existing.id} (${existing._duplicateReason})`
                );
                await rememberIdempotentBookingId(userId, idempotencyKey, existing.id);
                return {
                    message: existing.agentBroadcastHeld
                        ? "Booking Created. Agents will be notified when shops open."
                        : "Booking Created",
                    agentBroadcastHeld: !!existing.agentBroadcastHeld,
                    bookingId: existing.id,
                    orderTrackId: existing.orderTrackId || generateOrderTrackId(existing.id),
                    outstandingFeesOnBill: null,
                    isDuplicate: true,
                };
            }
            const result = await this._createBookingUnguarded(data, userId);
            await rememberIdempotentBookingId(userId, idempotencyKey, result?.bookingId);
            return result;
        });
    }

    /**
     * The booking this request repeats, or null. Only bookings that were fully
     * placed count (card: hold placed; cash: history written) and never cancelled
     * ones, so a retry after a failed attempt still goes through.
     */
    async _findDuplicateBooking(data, userId, idempotencyKey) {
        const placed = async (row) => {
            if (!row || Number(row.bookingStatusId) === CANCELLED_STATUS_ID) return false;
            if (row.paymentType === 'card' && !row.paymentIntentId) {
                // No card hold because the customer's credit paid all of it: placed too.
                const bill = await billingDetails.findOne({
                    where: { bookingId: row.id }, attributes: ['total', 'creditAtBooking'],
                });
                const credit = Number(bill?.creditAtBooking) || 0;
                if (!(credit > 0) || credit + 0.009 < Number(bill.total)) return false;
            } else if (row.paymentType === 'card') {
                return true;
            }
            const history = await bookingHistory.findOne({
                where: { bookingId: row.id },
                attributes: ['id'],
            });
            return !!history;
        };
        const attrs = [
            'id', 'orderTrackId', 'bookingStatusId', 'agentBroadcastHeld', 'paymentType',
            'paymentIntentId', 'pickupAddresId', 'createdAt',
        ];

        const idemId = await getIdempotentBookingId(userId, idempotencyKey);
        if (idemId) {
            const row = await booking.findOne({ where: { id: idemId, customerId: userId }, attributes: attrs });
            if (row && Number(row.bookingStatusId) !== CANCELLED_STATUS_ID) {
                row._duplicateReason = 'idempotency key';
                return row;
            }
        }

        if (data.setupIntentId) {
            const rows = await booking.findAll({
                where: { setupIntentId: data.setupIntentId, customerId: userId },
                attributes: attrs,
                order: [['id', 'ASC']],
            });
            for (const row of rows) {
                if (await placed(row)) {
                    row._duplicateReason = 'same setupIntentId';
                    return row;
                }
            }
        }

        // Same order moments ago (any payment type).
        let collectionDate;
        let timeFrom;
        let timeTo;
        try {
            collectionDate = this._getDatePart(data.collectionDate, 'collectionDate');
            timeFrom = this._getTimePart(data.collectionTimeFrom, 'collectionTimeFrom');
            timeTo = this._getTimePart(data.collectionTimeTo, 'collectionTimeTo');
        } catch (_) {
            return null; // invalid request: the normal path reports it
        }
        const candidates = await booking.findAll({
            where: {
                customerId: userId,
                // DATE() of the stored value: a plain 'YYYY-MM-DD' compared with the
                // DATETIME column would be shifted by the process time zone.
                [Op.and]: [sequelize.where(fn('DATE', col('booking.collectionDate')), collectionDate)],
                collectionTimeFrom: timeFrom,
                collectionTimeTo: timeTo,
                bookingStatusId: { [Op.ne]: CANCELLED_STATUS_ID },
                createdAt: { [Op.gte]: new Date(Date.now() - DUPLICATE_ORDER_WINDOW_MS) },
            },
            attributes: attrs,
            order: [['id', 'ASC']],
        });
        if (!candidates.length) return null;

        const wantServices = [...new Set((data.services || [])
            .map((s) => Number(s?.serviceId)).filter((n) => Number.isFinite(n) && n > 0))].sort((a, b) => a - b);
        const sameAddress = async (row) => {
            if (!data.addNewAddress && data.pickUpAddressId) {
                return Number(row.pickupAddresId) === Number(data.pickUpAddressId);
            }
            const addr = data.pickUpAddress;
            if (!addr || !row.pickupAddresId) return false;
            const saved = await addressDb.findByPk(row.pickupAddresId, {
                attributes: ['id', 'lat', 'lng', 'streetAddress'],
            });
            if (!saved) return false;
            const close = (a, b) => Number.isFinite(Number(a)) && Number.isFinite(Number(b))
                && Math.abs(Number(a) - Number(b)) < 0.00001;
            if (!close(saved.lat, addr.lat) || !close(saved.lng, addr.lng)) return false;
            const norm = (v) => String(v || '').trim().toLowerCase();
            return !addr.streetAddress || !saved.streetAddress
                || norm(addr.streetAddress) === norm(saved.streetAddress);
        };

        for (const row of candidates) {
            if (!(await sameAddress(row))) continue;
            const lines = await customerSelectedService.findAll({
                where: { bookingId: row.id },
                attributes: ['serviceId'],
            });
            const haveServices = [...new Set(lines.map((l) => Number(l.serviceId)))].sort((a, b) => a - b);
            if (haveServices.join(',') !== wantServices.join(',')) continue;
            if (!(await placed(row))) continue;
            row._duplicateReason = 'same order within 2 minutes';
            return row;
        }
        return null;
    }

    async _createBookingUnguarded(data, userId) {
        const {
            collectionDate,
            collectionTimeFrom,
            collectionTimeTo,
            driverInstruction,
            frequency,
            deliveryDate,
            deliveryTimeFrom,
            deliveryTimeTo,
            pickUpAddress,
            dropOffAddress,
            addNewAddress,
            addNewDropOffAddress,
            dropOffSamePickUp,
            dropOffAddressId,
            pickUpAddressId,
            services,
            totalItems,
            totalBags,
            sameBagForAllServices,
            addressId,
            driverInstructionOptions,
            driverInstructionOptions1,
            preferencesArray,
            setupIntentId,
            paymentMethodId,
            stripeCustomerId: clientStripeCustomerId,
            tipAmount,
            clientTimeZone,
            couponCode: sentCouponCode,
            paymentType: rawPaymentType,
            repairItems,
            collectionImageUrls,
        } = data;
        let couponCode = sentCouponCode;

        const paymentType = normalizePaymentType(rawPaymentType);

        const customerRow = await users.findByPk(userId, { attributes: ['id', 'status', 'stripeCustomerId'] });
        if (!customerRow || isUserBlocked(customerRow.status)) {
            throw new ForbiddenError(ACCOUNT_BLOCKED_MESSAGE, { code: ACCOUNT_BLOCKED_CODE });
        }

        // Stripe customer = the signed-in user's own, as in createIntentUsingStripe (which
        // saves the card to it). The client-sent stripeCustomerId could be stale (another
        // account in the same browser, a new account) and made Stripe refuse the hold:
        // "The PaymentMethod ... does not belong to the Customer you supplied".
        // The client value is only a fallback for an account that has none stored yet.
        const stripeCustomerId = customerRow.stripeCustomerId || clientStripeCustomerId || null;
        if (clientStripeCustomerId && customerRow.stripeCustomerId && clientStripeCustomerId !== customerRow.stripeCustomerId) {
            console.warn(
                `[createBooking] user ${userId}: ignoring client stripeCustomerId ${clientStripeCustomerId}, using ${customerRow.stripeCustomerId}`
            );
        }

        console.log("stripeCustomerId==============>>>", stripeCustomerId);
        console.log("paymentType==============>>>", paymentType);
        console.log("🚀 ~ createBooking ~ req.body:", data);

        if (paymentType === "card" && !paymentMethodId) {
            throw new ValidationError(
                "Payment method is required for card bookings"
            );
        }

        // Unpaid fees from too many earlier orders: card only (the fees go on this order's bill).
        if (paymentType === "cash") {
            await require('../outstandingFeeService').assertCashAllowed(userId);
        }

        // Duplicates (same setupIntentId, same order moments ago, Idempotency-Key) are
        // caught in createBooking under the per-customer lock before this runs.

        let userAddressId;
        let userPickUpAddressId;
        let userDropOffAddressId;

        // Find zone information
        let findZone = await findZones(pickUpAddress.lat, pickUpAddress.lng);
        if (!findZone || findZone.length === 0) {
            throw new NotFoundError("No Zone found for these lat,lngs and coordinates");
        }
        let zoneId = findZone[0].id;
        let zoneUpfrontAmount = findZone[0].zoneMinimumAmount;
        let zoneSeviceCharge = findZone[0].serviceCharge;
        let cityId = findZone[0].city.id;
        let countryId = findZone[0].city.country.id;

        console.log("🚀 ~ createBooking ~ findZone:==============================", zoneId);
        console.log("🚀 ~ createBooking ~ findZone:------------------------------", zoneUpfrontAmount);
        console.log("🚀 ~ createBooking ~ findZone:======================+++++++++", zoneSeviceCharge);

        // Handle pick up address
        if (addNewAddress || !pickUpAddressId) {
            userAddressId = await addressAdder(
                addNewAddress,
                pickUpAddress,
                "pickUp",
                userId,
                pickUpAddressId,
                cityId,
                countryId
            );
            userPickUpAddressId = userAddressId;
        } else {
            userPickUpAddressId = pickUpAddressId;
        }

        // Handle drop off address
        if (dropOffSamePickUp === true) {
            userDropOffAddressId = userPickUpAddressId;
        } else if (addNewDropOffAddress || !dropOffAddressId) {
            userDropOffAddressId = await addressAdder(
                addNewAddress,
                dropOffAddress,
                "dropOff",
                userId
            );
        } else {
            userDropOffAddressId = dropOffAddressId;
        }

        // Normalize time strings to HH:mm:ss format before saving as-is
        const normalizedCollectionTimeFrom = this._getTimePart(collectionTimeFrom, 'collectionTimeFrom');
        const normalizedCollectionTimeTo   = this._getTimePart(collectionTimeTo,   'collectionTimeTo');
        const normalizedDeliveryTimeFrom   = this._getTimePart(deliveryTimeFrom,   'deliveryTimeFrom');
        const normalizedDeliveryTimeTo     = this._getTimePart(deliveryTimeTo,     'deliveryTimeTo');
        const normalizedCollectionDate     = this._getDatePart(collectionDate,     'collectionDate');
        const normalizedDeliveryDate       = this._getDatePart(deliveryDate,       'deliveryDate');

        const bookingServiceIds = (services || []).map((s) => s.serviceId).filter(Boolean);
        await assertDeliveryMeetsTurnaround(
            service,
            bookingServiceIds,
            normalizedCollectionDate,
            normalizedDeliveryDate,
            ValidationError
        );

        // A friend's referral code sent as the order's code (services/referrals/referralService.js):
        // sign-up only, so it is dropped and never links the customer. Never fails the order (the
        // code box already said why); a referral offer already on the account applies by itself.
        if (couponCode && (await require('../referrals/referralService').isReferralCode(couponCode))) {
            couponCode = null;
        }

        // A Promotions code (flag on) is checked before anything is written; legacy codes keep their path
        // below, except where Promotions run: there Coupons (Legacy) are off.
        await bookingPromotionService.assertLegacyCodeAllowed(couponCode, zoneId);
        const promotionCodeUsed = await bookingPromotionService.usesPromotionCode(couponCode, zoneId);
        if (promotionCodeUsed) {
            await bookingPromotionService.validateCodeForCheckout({
                code: couponCode,
                customerId: userId,
                zoneId,
                paymentType,
                collectionDate: normalizedCollectionDate,
                deliveryDate: normalizedDeliveryDate,
                serviceIds: bookingServiceIds,
            });
        }

        // Create booking
        // NOTE: Both setupIntentId and paymentMethodId are saved from frontend.
        // paymentIntentId is set at booking for card (auth hold); captured at Status 4.
        const { getCountryContextFromZoneId: resolveCountryFromZone } = require("../../utils/countryTimeZone");
        // The operational zone is the zone's country's (its slots are wall clock
        // there). The client's timeZone is display-only and never sets it.
        const bookingCountryCtx = await resolveCountryFromZone(zoneId);
        const operationalTimeZone = bookingCountryCtx.ianaTimeZone;
        const customerLocalTimeZone = clientTimeZone || null;

        // Only slots a shop in the zone can serve (working hours that day, takes new
        // orders, offers these services) — the same rule the slot list uses. Without
        // it an order could be placed that no shop can take (no_eligible_recipient).
        const { canZoneServeSlot } = require("../../utils/servableSlots");
        const weekdayOf = (day) => moment.utc(day, "YYYY-MM-DD").format("dddd");
        if (!(await canZoneServeSlot(zoneId, weekdayOf(normalizedCollectionDate),
            normalizedCollectionTimeFrom, normalizedCollectionTimeTo, { serviceIds: bookingServiceIds }))) {
            throw new ValidationError("No shop can collect at this time. Please choose another collection slot.",
                { code: "COLLECTION_SLOT_UNSERVABLE" });
        }
        if (!(await canZoneServeSlot(zoneId, weekdayOf(normalizedDeliveryDate),
            normalizedDeliveryTimeFrom, normalizedDeliveryTimeTo, { serviceIds: bookingServiceIds }))) {
            throw new ValidationError("No shop can deliver at this time. Please choose another delivery slot.",
                { code: "DELIVERY_SLOT_UNSERVABLE" });
        }

        const bookingData = await booking.create({
            collectionDate: normalizedCollectionDate,
            collectionTimeFrom: normalizedCollectionTimeFrom,
            collectionTimeTo: normalizedCollectionTimeTo,
            driverInstruction,
            frequency,
            deliveryDate: normalizedDeliveryDate,
            deliveryTimeFrom: normalizedDeliveryTimeFrom,
            deliveryTimeTo: normalizedDeliveryTimeTo,
            customerId: userId,
            bookingStatusId: 1,
            pickupAddresId: userPickUpAddressId,
            dropOffAddressId: userDropOffAddressId,
            totalItems: totalItems || 0,
            totalBags: totalBags != null && totalBags !== "" ? Number(totalBags) : null,
            sameBagForAllServices: sameBagForAllServices !== false,
            paymentConfirmed: false,
            partialPayment: false,
            zoneId: zoneId,
            driverInstructionOptions,
            driverInstructionOptions1,
            subTotal: 0,
            setupIntentId: paymentType === "card" ? setupIntentId : null,
            paymentMethodId: paymentType === "card" ? paymentMethodId : null,
            paymentType,
            operationalTimeZone,
            customerLocalTimeZone,
        });

        const ordertrackingNumber = generateOrderTrackId(bookingData.id);
        await bookingData.update({ orderTrackId: ordertrackingNumber });

        // Optional photos for the driver (door, gate, where the bags are), for any handover:
        // the website offers them on every booking. Older customer apps never send them.
        try {
            await saveCollectionImages(bookingData.id, collectionImageUrls);
        } catch (collectionImagesErr) {
            console.warn(
                `[createBooking] collection images save failed for booking ${bookingData.id}:`,
                collectionImagesErr?.message || collectionImagesErr
            );
        }

        try {
            await Promise.all([
                attachNoShowPolicyOnBooking(bookingData.id, zoneId),
                attachCancellationPolicyOnBooking(bookingData.id, zoneId),
                snapshotPoliciesOnBooking(bookingData.id, zoneId),
            ]);
        } catch (policyAttachErr) {
            console.warn(
                `[createBooking] policy snapshot attach failed for booking ${bookingData.id}:`,
                policyAttachErr?.message || policyAttachErr
            );
        }

        // Validate booking preferences. We will create rows after selected services
        // are created so we can attach customerSelectedServiceId.
        const validatedPreferences = [];
        if (preferencesArray && preferencesArray.length > 0) {
            const serviceIds = services.map(s => s.serviceId);

            for (const pref of preferencesArray) {
                const { preferenceTypeId, preferenceValueId, serviceId, parentPreferenceValueId } = pref;

                if (!preferenceTypeId || !preferenceValueId) {
                    throw new ValidationError(
                        "preferenceTypeId and preferenceValueId are required for each preference"
                    );
                }

                if (serviceId) {
                    const serviceExistsInBooking = services.some(s => Number(s.serviceId) === Number(serviceId));
                    if (!serviceExistsInBooking) {
                        throw new ValidationError(`serviceId ${serviceId} in preferences is not part of selected services`);
                    }

                    const servicePreferenceExists = await serviceWithPreferences.findOne({
                        where: {
                            serviceId: serviceId,
                            preferenceTypeId: preferenceTypeId,
                            status: true
                        }
                    });

                    if (!servicePreferenceExists) {
                        throw new ValidationError(
                            `Preference type ${preferenceTypeId} is not available for service ${serviceId}`
                        );
                    }
                    await zoneCatalogService.assertPreferenceEnabled(zoneId, {
                        serviceId,
                        preferenceTypeId,
                    });
                } else {
                    const servicePreferenceExists = await serviceWithPreferences.findOne({
                        where: {
                            serviceId: { [Op.in]: serviceIds },
                            preferenceTypeId: preferenceTypeId,
                            status: true
                        }
                    });

                    if (!servicePreferenceExists) {
                        throw new ValidationError(
                            `Preference type ${preferenceTypeId} is not available for any of the selected services`
                        );
                    }
                    await zoneCatalogService.assertPreferenceEnabled(zoneId, {
                        preferenceTypeId,
                        serviceIds,
                    });
                }

                const preferenceValue = await preferenceValues.findOne({
                    where: {
                        id: preferenceValueId,
                        preferenceTypeId: preferenceTypeId,
                        status: true
                    }
                });

                if (!preferenceValue) {
                    throw new ValidationError(
                        `Preference value ${preferenceValueId} is invalid or does not belong to preference type ${preferenceTypeId}`
                    );
                }

                validatedPreferences.push({
                    bookingId: bookingData.id,
                    serviceId: serviceId || null,
                    preferenceTypeId: preferenceTypeId,
                    preferenceValueId: preferenceValueId,
                    parentPreferenceValueId: parentPreferenceValueId || null,
                    preferenceInstruction: pref.preferenceInstruction || null
                });
            }
        }

        let total = 0;
        let categoryCharge = 0;

        const { date: currentDate, time: currentTime } = this._getWallClockDateTime(operationalTimeZone);
        console.log(currentDate);
        console.log(currentTime);

        // Coupon is applied against laundry merchandise only (not zone prepaid).
        // Validated after service lines are priced; invoice finalize re-resolves.
        let appliedCouponId = null;
        let discount = 0;

        let serviceCreate = [];
        if (services && services.length > 0) {
            const serviceData = [];
            for (const service of services) {
                let unitPrice = null;
                await zoneCatalogService.assertLineEnabled(zoneId, {
                    serviceId: service.serviceId,
                    categoryId: service.categoryId,
                    subCategoryId: service.subCategoryId,
                });
                if (service.subCategoryId) {
                    const resolved = await zoneCatalogService.resolvePrice(zoneId, {
                        subCategoryId: service.subCategoryId,
                    });
                    unitPrice = resolved.price;
                }

                const serviceObj = {
                    bookingId: bookingData.id,
                    serviceId: service.serviceId,
                    date: currentDate,
                    time: currentTime,
                    status: true,
                };
                if (service.categoryId) serviceObj.categoryId = service.categoryId;
                if (service.subCategoryId) serviceObj.subCategoryId = service.subCategoryId;
                if (Number.isFinite(unitPrice) && unitPrice >= 0) {
                    serviceObj.categoryPrice = unitPrice;
                }
                if (service.serviceInstruction) serviceObj.serviceInstruction = service.serviceInstruction;
                if (service.items != null && service.items !== '') {
                    serviceObj.items = Number(service.items);
                }
                const bagVal = service.bags ?? service.bagsCount;
                if (bagVal != null && bagVal !== '') {
                    const n = Number(bagVal);
                    if (Number.isFinite(n) && n > 0) serviceObj.bags = Math.floor(n);
                }

                serviceData.push(serviceObj);
            }
            categoryCharge = serviceData.reduce((acc, row) => {
                const qty = Number(row.items) > 0 ? Number(row.items) : 1;
                return acc + parseFloat(row.categoryPrice || 0) * qty;
            }, 0);
            total = parseFloat(categoryCharge.toFixed(2));
            console.log("🚀 ~ createBooking ~ serviceData:", serviceData);
            serviceCreate = await customerSelectedService.bulkCreate(serviceData);
            console.log("🚀 ~ createBooking ~ serviceCreate:", serviceCreate);

            // Expand repairing service into per-garment rows + add-ons + images.
            if (Array.isArray(repairItems) && repairItems.length > 0) {
                serviceCreate = await this._persistRepairItemsForBooking({
                    bookingId: bookingData.id,
                    serviceCreate,
                    repairItems,
                    currentDate,
                    currentTime,
                    selectedServiceIds: (services || []).map((s) => Number(s.serviceId)),
                });
            }

            // Create booking preferences and attach them under each selected service
            // whenever serviceId is provided in preferencesArray.
            if (validatedPreferences.length > 0) {
                const selectedServiceMap = new Map();
                serviceCreate.forEach(selectedService => {
                    const key = Number(selectedService.serviceId);
                    if (!selectedServiceMap.has(key)) {
                        selectedServiceMap.set(key, []);
                    }
                    selectedServiceMap.get(key).push(selectedService.id);
                });

                const bookingPreferencesToCreate = validatedPreferences.map(pref => {
                    let customerSelectedServiceId = null;

                    if (pref.serviceId) {
                        const ids = selectedServiceMap.get(Number(pref.serviceId)) || [];
                        customerSelectedServiceId = ids.length > 0 ? ids[0] : null;
                    }

                    return {
                        bookingId: pref.bookingId,
                        customerSelectedServiceId,
                        preferenceTypeId: pref.preferenceTypeId,
                        preferenceValueId: pref.preferenceValueId,
                        parentPreferenceValueId: pref.parentPreferenceValueId,
                        preferenceInstruction: pref.preferenceInstruction
                    };
                });

                await bookingPreference.bulkCreate(bookingPreferencesToCreate);
            }

            // ── Snapshot customer's original selections immediately at booking creation ──
            try {
                const snapServices = await customerSelectedService.findAll({
                    where: { bookingId: bookingData.id, status: true }
                });
                for (const svc of snapServices) {
                    const snap = await customerOriginalServiceSnapshot.create({
                        bookingId:          bookingData.id,
                        serviceId:          svc.serviceId          ?? null,
                        categoryId:         svc.categoryId         ?? null,
                        subCategoryId:      svc.subCategoryId      ?? null,
                        items:              svc.items               ?? null,
                        bags:               svc.bags                ?? null,
                        categoryPrice:      svc.categoryPrice       ?? null,
                        serviceInstruction: svc.serviceInstruction  ?? null,
                    });
                    const svcPrefs = await bookingPreference.findAll({
                        where: { bookingId: bookingData.id, customerSelectedServiceId: svc.id }
                    });
                    if (svcPrefs.length > 0) {
                        await customerOriginalPreferenceSnapshot.bulkCreate(
                            svcPrefs.map((p) => ({
                                bookingId:               bookingData.id,
                                snapshotServiceId:       snap.id,
                                preferenceTypeId:        p.preferenceTypeId        ?? null,
                                preferenceValueId:       p.preferenceValueId       ?? null,
                                parentPreferenceValueId: p.parentPreferenceValueId ?? null,
                                preferenceInstruction:   p.preferenceInstruction   ?? null,
                            }))
                        );
                    }
                }
                const bookingLevelPrefs = await bookingPreference.findAll({
                    where: { bookingId: bookingData.id, customerSelectedServiceId: null }
                });
                if (bookingLevelPrefs.length > 0) {
                    await customerOriginalPreferenceSnapshot.bulkCreate(
                        bookingLevelPrefs.map((p) => ({
                            bookingId:               bookingData.id,
                            snapshotServiceId:       null,
                            preferenceTypeId:        p.preferenceTypeId        ?? null,
                            preferenceValueId:       p.preferenceValueId       ?? null,
                            parentPreferenceValueId: p.parentPreferenceValueId ?? null,
                            preferenceInstruction:   p.preferenceInstruction   ?? null,
                        }))
                    );
                }
            } catch (snapErr) {
                console.error(`⚠️ Failed to snapshot customer selections for booking ${bookingData.id}:`, snapErr.message);
            }
        } else if (services.length === 0) {
            throw new ValidationError(
                "Cannot Continue without Selection of Service Types",
                "Select Minimum one Service Type"
            );
        }

        const upfrontAmount = zoneUpfrontAmount;
        console.log("🚀 ~ createBooking ~ upfrontAmount:", upfrontAmount);

        // Laundry estimate from priced customer lines (bags-only often £0 until agent invoice).
        const laundryEstimate = parseFloat(total) || 0;
        if (couponCode && !promotionCodeUsed) {
            const couponResult = await couponService.validateCoupon(
                couponCode,
                laundryEstimate,
                userId,
                { zoneId }
            );
            appliedCouponId = couponResult.couponId;
            // Invoice-only: never store a money discount at booking / prepaid.
            discount = 0;
        }

        // Who pays the booking payment (card orders): shown to the customer after booking.
        let bookingPayment = null;

        // Prepaid basket (auth hold / Pay Now) — never reduced by laundry promo. Customer
        // credit can pay part of it (applyCreditAtBooking below).
        const parsedUpfront = parseFloat(upfrontAmount) || 0;
        const parsedServiceCharge = parseFloat(zoneSeviceCharge) || 0;
        const parsedTip = parseFloat(tipAmount) || 0;
        const prepaidTotal = parseFloat(
            (parsedUpfront + parsedServiceCharge + parsedTip).toFixed(2)
        );

        await billingDetails.create({
            bookingId: bookingData.id,
            upfrontAmount,
            serviceCharge: parsedServiceCharge,
            discount,
            // Until invoice: store prepaid authorized amount (not prepaid − discount).
            total: prepaidTotal,
            categoryCharge: laundryEstimate,
            paymentStatus: "Pending",
            prepaidTipAmount: paymentType === "cash" ? 0 : parsedTip,
        });

        // Reserve redemption even when provisional discount is £0 (bags-only / deferred min).
        if (appliedCouponId) {
            await couponService.recordRedemption(
                appliedCouponId,
                userId,
                bookingData.id,
                discount
            );
        }

        // Hold this booking's promotions (entered code + automatic). Money is decided at invoice.
        // A promotions failure never blocks the booking.
        try {
            await bookingPromotionService.attachAtBooking({
                bookingId: bookingData.id,
                customerId: userId,
                zoneId,
                couponCode: promotionCodeUsed ? couponCode : null,
                paymentType,
                collectionDate: normalizedCollectionDate,
                deliveryDate: normalizedDeliveryDate,
            });
        } catch (promoErr) {
            console.error(`[promotions] booking ${bookingData.id}: attach failed`, promoErr.message);
        }

        await bookingHistory.create({
            date: currentDate,
            time: currentTime,
            bookingId: bookingData.id,
            bookingStatusId: 1,
        });

        let tipCreate = await tip.create({
            bookingId: bookingData.id,
            amount: tipAmount,
        });

        await booking.update(
            {
                orderAmount: total || 0,
                orderTrackId: ordertrackingNumber,
                orderExpireTime: null,
                partialPayment: paymentType !== "cash",
                subTotal: prepaidTotal,
                tipId: tipCreate.id,
            },
            { where: { id: bookingData.id } }
        );

        if (paymentType === "card" && paymentMethodId && stripeCustomerId) {
            try {
                await attachPaymentMethodToCustomer(stripeCustomerId, paymentMethodId);
            } catch (attachErr) {
                // Same as a failed hold below: the booking did not go ahead, so it must not stay
                // open (status 1) holding promotions; cancel it and give the holds back.
                console.error(`❌ Card attach failed for booking ${bookingData.id}:`, attachErr.message);
                await booking.update({ bookingStatusId: 19 }, { where: { id: bookingData.id } });
                await bookingPromotionService.releaseForBooking(bookingData.id, 'Card authorization failed');
                throw new ValidationError(
                    `Card authorization failed: ${String(attachErr.message || "unable to use this card").trim()}`
                );
            }

            const prepaidAmount = getPickupChargeAmount(
                parsedUpfront,
                parsedServiceCharge,
                parsedTip
            );
            if (prepaidAmount <= 0) {
                throw new ValidationError(
                    "Cannot create authorization hold — prepaid amount is zero"
                );
            }

            // The customer's credit pays first; only the rest is held on the card. When credit
            // covers it all there is no hold: the saved card is for the final bill only.
            const paidWith = await bookingPromotionService.applyCreditAtBooking({
                bookingId: bookingData.id,
                customerId: userId,
                zoneId,
                paymentType,
                prepaidTotal: prepaidAmount,
            });
            const holdAmount = paidWith.cardAmount;
            bookingPayment = { total: prepaidAmount, creditUsed: paidWith.creditUsed, onCard: holdAmount };

            const customerRow = await users.findOne({
                where: { id: userId },
                attributes: ["id", "firstName", "lastName", "email"],
            });

            const promotions = await bookingPromotionService
                .stripePromoSnapshot(bookingData.id)
                .catch(() => null);

            const stripePresentation = buildStripeChargePresentation({
                chargeType: "booking_auth_hold",
                bookingId: bookingData.id,
                orderTrackId: ordertrackingNumber,
                amount: holdAmount,
                currency: (await zoneCurrency(zoneId)).currencyCode,
                paymentType: "card",
                customer: customerRow || { id: userId },
                agent: {},
                billing: {
                    upfrontAmount: parsedUpfront,
                    serviceFee: parsedServiceCharge,
                    driverTip: parsedTip,
                },
                zoneId,
                promotions,
            });

            if (holdAmount > 0) try {
                const authHold = await createAuthorizationHold(
                    holdAmount,
                    stripeCustomerId,
                    paymentMethodId,
                    `booking-${bookingData.id}-auth-hold`,
                    stripePresentation
                );

                await booking.update(
                    {
                        paymentIntentId: authHold.id,
                        pickupPaymentIntentId: authHold.id,
                        // Captured later at On the Way — hold is not a capture
                        paymentConfirmed: false,
                    },
                    { where: { id: bookingData.id } }
                );

                console.log(
                    `✅ Auth hold ${authHold.id} placed for booking ${bookingData.id} amount=${holdAmount}`
                );
            } catch (holdErr) {
                console.error(
                    `❌ Auth hold failed for booking ${bookingData.id}:`,
                    holdErr.message
                );
                await booking.update(
                    { bookingStatusId: 19 },
                    { where: { id: bookingData.id } }
                );
                await bookingPromotionService.releaseForBooking(bookingData.id, 'Card authorization failed');
                throw new ValidationError(
                    `Card authorization failed: ${holdErr.message || "unable to place hold"}`
                );
            }
        } else if (paymentType === "card") {
            await bookingPromotionService.releaseForBooking(bookingData.id, 'Booking not placed: no Stripe customer');
            throw new ValidationError(
                "Stripe customer ID is required for card bookings"
            );
        }

        let bookingId = bookingData.id;
        const { getCountryContextFromZoneId } = require("../../utils/countryTimeZone");
        const countryCtx = await getCountryContextFromZoneId(zoneId);
        const resolvedTz = operationalTimeZone;
        const platformOpenNow = await isPlatformOpenNow(countryCtx.countryId);
        const zoneOpenNow =
            platformOpenNow &&
            (await isAnyShopOpenInZone(zoneId));
        let agentBroadcastHeld = false;

        if (!platformOpenNow) {
            const afterHoursExpiry = await getAfterHoursOrderExpireTime(
                countryCtx.countryId,
                new Date()
            );
            agentBroadcastHeld = true;
            await booking.update(
                {
                    agentBroadcastHeld: true,
                    agentVisibleAt: null,
                    orderExpireTime: afterHoursExpiry.orderExpireTime,
                    placedOutsidePlatformHours: true,
                },
                { where: { id: bookingId } }
            );
            console.log(
                `[createBooking] booking ${bookingId} held (after-hours) — expires ${afterHoursExpiry.platformOpenDay} ${afterHoursExpiry.orderExpireTime} tz=${resolvedTz}`
            );
            const { releaseHeldBookingsForZone } = require("../bookingHeldReleaseService");
            await releaseHeldBookingsForZone(zoneId);
        } else if (!zoneOpenNow) {
            agentBroadcastHeld = true;
            await booking.update(
                {
                    agentBroadcastHeld: true,
                    agentVisibleAt: null,
                    orderExpireTime: null,
                },
                { where: { id: bookingId } }
            );
            console.log(
                `[createBooking] booking ${bookingId} held — no shop open in zone ${zoneId} (tz=${resolvedTz})`
            );
        } else {
            const visibleAt = new Date();
            const expireTime = getOrderExpireTime(resolvedTz);

            // --- Preferred-shop Phase-1 check ---
            // If this customer has a previous completed order, give that shop a
            // PREFERRED_SHOP_WINDOW_MINUTES head-start before broadcasting to all.
            const runtimeSettings = require('../Admin/runtimeSettingsService');
            const { resolvePreferredShop, SKIP_REASONS } = require('../preferredShopResolver');
            const preferredEnabled = await runtimeSettings.getBoolean('preferredShopEnabled');
            const preferredWindowMins = preferredEnabled
                ? await runtimeSettings.getInteger('preferredShopWindowMinutes')
                : 0;
            const preferredResult = preferredEnabled
                ? await resolvePreferredShop({
                      customerId: userId,
                      zoneId,
                      services,
                      collectionDate: normalizedCollectionDate,
                      collectionTimeFrom: normalizedCollectionTimeFrom,
                      collectionTimeTo: normalizedCollectionTimeTo,
                      deliveryDate: normalizedDeliveryDate,
                      deliveryTimeFrom: normalizedDeliveryTimeFrom,
                      deliveryTimeTo: normalizedDeliveryTimeTo,
                  })
                : { shop: null, skipReason: SKIP_REASONS.DISABLED };
            const preferredShop = preferredResult.shop;

            if (preferredShop) {
                const preferredShopExpiresAt = new Date(Date.now() + preferredWindowMins * 60 * 1000);
                await booking.update(
                    {
                        agentBroadcastHeld: false,
                        agentVisibleAt: visibleAt,
                        orderExpireTime: expireTime,
                        placedOutsidePlatformHours: false,
                        preferredShopAgentId: preferredShop.user.id,
                        preferredShopExpiresAt,
                        preferredShopBroadcastDone: false,
                        preferredShopSkipReason: null,
                    },
                    { where: { id: bookingId } }
                );
                    console.log(
                        `[createBooking] booking ${bookingId} → preferred-shop phase-1 agent=${preferredShop.user.id} shop=${preferredShop.id} expiresAt=${preferredShopExpiresAt.toISOString()} window=${preferredWindowMins}m candidates=${preferredResult.candidateShopIds?.length ?? 0}`
                    );

                // Fetch booking details to build the notification payload
                const bookingDetailsForNotify = await booking.findOne({
                    where: { id: bookingId },
                    include: [
                        { model: users, as: 'customer', attributes: ['id', 'firstName', 'lastName', 'email', 'phoneNum', 'userTypeId', 'image'] },
                        { model: addressDb, as: 'pickupAddress', attributes: ['id', 'streetAddress', 'district', 'province', 'postalcode', 'lat', 'lng', 'addressType'] },
                        { model: addressDb, as: 'dropOffAddress', required: false, attributes: ['id', 'streetAddress', 'district', 'province', 'postalcode', 'lat', 'lng', 'addressType'] },
                        { model: billingDetails, as: 'billingDetail', attributes: ['total', 'serviceCharge', 'categoryCharge'] },
                        { model: zone, attributes: ['id', 'zoneMinimumAmount', 'serviceCharge', 'currencyUnitId'] },
                    ].filter(Boolean),
                });

                if (bookingDetailsForNotify) {
                    const sent = await notifyPreferredShopOnly(
                        bookingId, preferredShop, bookingDetailsForNotify,
                        collectionDate, collectionTimeTo, collectionTimeFrom,
                        deliveryDate, deliveryTimeTo, deliveryTimeFrom,
                        resolvedTz, preferredWindowMins
                    );
                    if (!sent) {
                        // Preferred shop notify failed — fall back to full broadcast
                        await booking.update(
                            { preferredShopAgentId: null, preferredShopExpiresAt: null, preferredShopBroadcastDone: true },
                            { where: { id: bookingId } }
                        );
                        await bookingEventSentCheckTheShops(
                            bookingId, zoneId, collectionDate, collectionTimeTo, collectionTimeFrom,
                            deliveryDate, deliveryTimeTo, deliveryTimeFrom, services
                        );
                    }
                }
            } else {
                // No preferred shop — broadcast to all as normal
                await booking.update(
                    {
                        agentBroadcastHeld: false,
                        agentVisibleAt: visibleAt,
                        orderExpireTime: expireTime,
                        placedOutsidePlatformHours: false,
                        preferredShopBroadcastDone: true,
                        preferredShopSkipReason: preferredResult.skipReason || null,
                    },
                    { where: { id: bookingId } }
                );
                console.log(
                    `[createBooking] booking ${bookingId} → broadcast (preferred skipped: ${preferredResult.skipReason || 'none'}) acceptWindowMinutes=${BOOKING_ACCEPT_WINDOW_MINUTES} orderExpireTimeClock=${expireTime} tz=${resolvedTz}`
                );

                const {
                    notifiedCount,
                    serviceEligibleShopCount,
                    slotFullShopCount,
                    fullSlotExample,
                    zoneShopCount,
                } = await bookingEventSentCheckTheShops(
                    bookingId,
                    zoneId,
                    collectionDate,
                    collectionTimeTo,
                    collectionTimeFrom,
                    deliveryDate,
                    deliveryTimeTo,
                    deliveryTimeFrom,
                    services
                );

                if (notifiedCount === 0) {
                    agentBroadcastHeld = true;
                    await booking.update(
                        {
                            agentBroadcastHeld: true,
                            agentVisibleAt: null,
                            orderExpireTime: null,
                        },
                        { where: { id: bookingId } }
                    );
                    console.log(
                        `[createBooking] booking ${bookingId} held — zone open but no agent notified`
                    );
                }

                // Service coverage gap: shops exist in the zone but none offer ALL of
                // the customer's selected services → notify admin for manual assignment.
                if (zoneShopCount > 0 && serviceEligibleShopCount === 0) {
                    await notifyAdminNoEligibleAgent(bookingId, zoneId);
                } else if (notifiedCount === 0 && slotFullShopCount > 0) {
                    // Shops can do it but every one is full in this slot.
                    await notifyAdminSlotsFull(bookingId, zoneId, { slotFullShopCount, fullSlotExample });
                }
            }
        }

        // Recurring plan only once the booking is fully made (validated, card
        // hold placed, routed): a failed booking must never leave a live plan
        // that keeps creating orders.
        try {
            const recurringBookingService = require('./recurringBookingService');
            await recurringBookingService.ensurePlanForBooking(bookingData.id);
        } catch (err) {
            console.warn(
                `[createBooking] recurring plan bootstrap skipped for booking ${bookingData.id}:`,
                err?.message || err
            );
        }

        // Send booking confirmation email (non-blocking)
        try {

            // Fetch customer info
            const customerData = await users.findOne({
                where: { id: userId },
                attributes: ['firstName', 'email']
            });

            // Fetch pickup address
            const pickupAddressData = await addressDb.findOne({
                where: { id: userPickUpAddressId },
                attributes: ['streetAddress', 'district', 'postalcode']
            });

            const addressLine = [
                pickupAddressData?.streetAddress,
                pickupAddressData?.district
            ].filter(Boolean).join(', ');

            await enqueueEmail('bookingConfirmation', {
                email: customerData?.email,
                userName: customerData?.firstName || 'Customer',
                orderNumber: ordertrackingNumber,
                address: addressLine,
                postcode: pickupAddressData?.postalcode || '',
                pickupDate: normalizedCollectionDate,
                pickupTimeFrom: normalizedCollectionTimeFrom,
                pickupTimeTo: normalizedCollectionTimeTo,
                dropoffDate: normalizedDeliveryDate,
                dropoffTimeFrom: normalizedDeliveryTimeFrom,
                dropoffTimeTo: normalizedDeliveryTimeTo,
                upfrontAmount: parsedUpfront,
                currency: (await zoneCurrency(zoneId)).currencySymbol,
                bookingId: bookingData.id
            }, { dedupeKey: `bookingConfirmation:${ordertrackingNumber}` });
        } catch (emailError) {
            console.error('⚠️ Failed to queue booking confirmation email:', emailError.message);
        }

        // The customer's unpaid fees from earlier orders go on this order's bill (same currency).
        let outstandingFeesOnBill = null;
        try {
            const feeService = require('../outstandingFeeService');
            const { currencyCode } = await zoneCurrency(zoneId);
            const onBill = await feeService.applyFeesToBooking(
                { id: bookingData.id, customerId: userId, orderTrackId: ordertrackingNumber },
                { currency: currencyCode, actorType: 'customer' }
            );
            if (onBill.length) {
                outstandingFeesOnBill = {
                    total: Math.round(onBill.reduce((sum, f) => sum + Number(f.amount || 0), 0) * 100) / 100,
                    currency: currencyCode,
                    count: onBill.length,
                };
            }
        } catch (feeErr) {
            console.error(`[createBooking] booking ${bookingData.id}: unpaid fees not added:`, feeErr.message);
        }

        return {
            message: agentBroadcastHeld
                ? "Booking Created. Agents will be notified when shops open."
                : "Booking Created",
            agentBroadcastHeld,
            bookingId: bookingData.id,
            orderTrackId: ordertrackingNumber,
            outstandingFeesOnBill,
            // { total, creditUsed, onCard, currency, currencySymbol } for card orders, else null.
            bookingPayment: bookingPayment ? { ...bookingPayment, ...(await zoneCurrency(zoneId).then(
                ({ currencyCode, currencySymbol }) => ({ currency: currencyCode, currencySymbol })
            )) } : null,
        };
    }

    /**
     * Update Booking Upfront Amount
     * @param {Object} data - Update data
     * @param {string} data.bookingId - Booking ID
     * @param {string} data.IntentId - Payment Intent ID
     * @returns {Object} - Result object
     */
    async updateBookingUpfrontAmount(data) {
        const { bookingId, IntentId } = data;
        if (!bookingId || !IntentId) {
            throw new ValidationError("Booking ID and Intent ID are required");
        }
        const intentDataGet = await getIntent(IntentId);
        if (!intentDataGet) {
            throw new ValidationError("Intent Not Get");
        }
        if (intentDataGet.status === "succeeded") {
            await booking.update(
                {
                    partialPayment: true,
                },
                { where: { id: bookingId } }
            );
        } else {
            throw new ValidationError("Intent Not Succeeded");
        }

        return { message: "Payment Updated Successfully" };
    }

    /**
     * Show Customer On Hold Reason
     * @param {Object} data - Request data
     * @param {string} data.bookingId - Booking ID
     * @returns {Object} - Result object with customer option data
     */
    async onHoldCustomerShow(data) {
        const { bookingId } = data;
        if (!bookingId) {
            throw new ValidationError("Booking ID is required");
        }
        const userFound = await booking.findOne({
            where: {
                id: bookingId,
            },
            include: [
                {
                    model: users,
                    as: "customer",
                    attributes: ["id", "email"],
                },
            ],
        });
        console.log("🚀 ~ onHoldCustomerShow ~ userFound:", userFound.customer.id);
        if (!userFound) {
            throw new NotFoundError("No User Found");
        }
        const optionIdFound = await OnHoldConfirmation.findOne({
            where: {
                bookingId: bookingId,
            },
            include: [
                {
                    model: onHoldOption,
                    as: "agentHoldId",
                },
            ],
            attributes: ["onHoldOptionId"],
        });
        console.log("🚀 ~ onHoldCustomerShow ~ optionIdFound:", optionIdFound);
        if (!optionIdFound) {
            throw new NotFoundError("No Option ID Found");
        }
        const customerOptionFound = await onHoldCustomerOption.findOne({
            where: {
                onHoldOptionId: optionIdFound.onHoldOptionId,
            },
            attributes: ["id", "option", "title", "conformationText", "notConfirmText"],
        });
        if (!customerOptionFound) {
            throw new NotFoundError("No Customer Option Found");
        }
        return {
            message: "Customer On Hold Response Show",
            data: customerOptionFound
        };
    }

    /**
     * Update Customer Response for On Hold Booking
     * @param {Object} data - Request data
     * @param {string} data.bookingId - Booking ID
     * @param {boolean} data.customerResponse - Customer response (true/false)
     * @returns {Object} - Result object
     */
    async customerResponseUpdate(data) {
        const { bookingId, customerResponse, customerId } = data;

        const bookingFind = await booking.findOne({
            where: {
                id: bookingId,
            },
            include: [
                {
                    model: addressDb,
                    as: "laundryShop",
                    attributes: ["id", "userId"],
                    include: [
                        {
                            model: users,
                            attributes: ["id", "firstName", "lastName", "userTypeId"],
                        },
                    ],
                },
            ],
        });
        if (!bookingFind || Number(bookingFind.customerId) !== Number(customerId)) {
            throw new NotFoundError("Booking not found");
        }
        if (Number(bookingFind.bookingStatusId) !== 18) {
            throw new ValidationError("This order is not waiting for your answer");
        }
        if (typeof customerResponse !== "boolean") {
            throw new ValidationError("customerResponse must be boolean");
        }
        const userId = bookingFind.laundryShop?.user?.id;

        await OnHoldConfirmation.update(
            {
                customerResponse: customerResponse,
                responseConformation: true,
            },
            { where: { bookingId: bookingId, deleted: false } }
        );

        const { date: currentDate, time: currentTime } = this._getWallClockDateTime(
            await resolveBookingOperationalTimeZone(bookingFind)
        );

        await booking.update(
            {
                bookingStatusId: 22,
            },
            { where: { id: bookingId } }
        );

        await bookingHistory.create({
            bookingId: bookingId,
            bookingStatusId: 22,
            date: currentDate,
            time: currentTime,
        });

        let eventData = {
            type: "customerResponse",
            data: {
                customerResponse: customerResponse,
                bookingId: bookingId,
            },
        };

        if (userId) sendEvent(userId, eventData);

        return { message: "Customer Response" };
    }

    /**
     * Get All Customer Bookings
     * @param {Object} data - Request data
     * @param {string} data.userId - User ID
     * @returns {Object} - Result object with bookings data
     */
    async allBookings(data) {
        const { userId } = data;

        const findAllBooking = await booking.findAll({
            where: {
                customerId: userId,
            },
            include: [
                {
                    model: bookingStatus,
                    attributes: ["title", "description"],
                },
            ],
            attributes: ["id", "orderAmount", "orderTrackId", "bookingStatusId", "collectionDate", "collectionTimeFrom", "collectionTimeTo", "deliveryDate", "deliveryTimeFrom", "deliveryTimeTo", "driverInstructionOptions", "driverInstructionOptions1", "pickupAttemptCount", "pickupRescheduleRequired", "deliveryAttemptCount", "noShowFeeAccrued"],
        });
        if (!findAllBooking || findAllBooking.length === 0) {
            throw new NotFoundError("No Bookings Found");
        }

        await ensureOrderTrackIds(booking, findAllBooking);

        let aggregates = new Map();
        try {
            const {
                getRefundAggregatesByBookingIds,
            } = require('../Admin/adminRefundService');
            aggregates = await getRefundAggregatesByBookingIds(
                findAllBooking.map((b) => b.id)
            );
        } catch (err) {
            console.warn('[allBookings] refund aggregates skipped:', err?.message || err);
        }

        const bookingsWithRefunds = findAllBooking.map((row) => {
            const plain = row.get ? row.get({ plain: true }) : row;
            const agg = aggregates.get(Number(plain.id));
            const totalRefunded = agg ? Number(agg.totalRefunded || 0) : 0;
            const count = agg ? Number(agg.count || 0) : 0;
            return {
                ...plain,
                refunds: {
                    totalRefunded,
                    count,
                    hasRefund: totalRefunded > 0.009 || count > 0,
                    isFullyRefunded: Number(plain.bookingStatusId) === 21,
                    latestReason: agg?.latestReason || null,
                    latestChannel: agg?.latestChannel || null,
                },
            };
        });

        return {
            message: "Customer All Bookings",
            data: bookingsWithRefunds,
        };
    }

    /**
     * Get Booking Details by ID
     * @param {Object} data - Request data
     * @param {string} data.bookingId - Booking ID (optional)
     * @param {string} data.orderTrackId - Order Track ID (optional)
     * @returns {Object} - Result object with booking details
     */
    async bookingDetailsById(data) {
        const { bookingId, orderTrackId } = data;

        let whereCondition = {};

        if (bookingId) {
            whereCondition.id = bookingId;
        } else {
            whereCondition.orderTrackId = orderTrackId;
        }

        const bookingFind = await booking.findOne({
            where: whereCondition,
            include: [
                {
                    model: users,
                    as: "customer",
                    attributes: ["id", "firstName", "lastName", "email"],
                },
                {
                    model: addressDb,
                    as: "pickupAddress",
                    attributes: [
                        "id",
                        "title",
                        "customAddressTitle",
                        "hotelName",
                        "apartmentNumber",
                        "floor",
                        "streetAddress",
                        "district",
                        "province",
                        "postalcode",
                        "lat",
                        "lng",
                        "addressType",
                        "isDefault",
                    ],
                },
                {
                    model: addressDb,
                    as: "dropOffAddress",
                    attributes: [
                        "id",
                        "title",
                        "customAddressTitle",
                        "hotelName",
                        "apartmentNumber",
                        "floor",
                        "streetAddress",
                        "district",
                        "province",
                        "postalcode",
                        "lat",
                        "lng",
                        "addressType",
                        "isDefault",
                    ],
                },
                {
                    model: customerSelectedService,
                    where:{
                        status:true
                    },
                    required: false,
                    attributes: [
                        "id",
                        "date",
                        "time",
                        "categoryprice",
                        "categoryId",
                        "serviceId",
                        "subCategoryId",
                        "items",
                        "bags",
                        "serviceInstruction",
                    ],
                    include: [
                        {
                            model: service,
                            attributes: ["id", "name", "status", "image"],
                            required: false,
                            paranoid: false,
                        },
                        {
                            model: categories,
                            attributes: ["id", "name", "status", "image", "description"],
                            required: false,
                            paranoid: false,
                        },
                        {
                            model: subCategories,
                            attributes: ["id", "name", "status", "price", "unitCount"],
                            required: false,
                            paranoid: false,
                        },
                        {
                            // The shop's split of this service into lines, with its note per line.
                            model: customerSelectedServiceLine,
                            as: 'serviceLines',
                            required: false,
                            separate: true,
                            order: [['lineNum', 'ASC']],
                            attributes: ['id', 'lineNum', 'items', 'instructions'],
                        },
                        {
                            model: customerSelectedServiceAddOn,
                            as: 'addOns',
                            required: false,
                            attributes: ['id', 'addOnServiceId', 'price', 'items', 'instructions', 'pieces'],
                            include: [
                                {
                                    model: addOnServices,
                                    as: 'addOnService',
                                    attributes: ['id', 'name', 'price'],
                                    required: false,
                                },
                            ],
                        },
                        {
                            model: bookingPreference,
                            as: 'selectedServicePreferences',
                            required: false,
                            attributes: [
                                "id",
                                "customerSelectedServiceId",
                                "preferenceTypeId",
                                "preferenceValueId",
                                "parentPreferenceValueId",
                                "preferenceInstruction",
                            ],
                            include: [
                                {
                                    model: preferenceTypes,
                                    attributes: ["id", "name"],
                                    required: false,
                                },
                                {
                                    model: preferenceValues,
                                    attributes: ["id", "value"],
                                    required: false,
                                },
                            ],
                        },
                        buildRepairItemsInclude(dbModels),
                    ].filter(Boolean),
                },
                buildBookingLevelRepairItemsInclude(dbModels),
                {
                    model: bookingPreference,
                    as: 'bookingPreferences',
                    required: false,
                    attributes: [
                        "id",
                        "customerSelectedServiceId",
                        "preferenceTypeId",
                        "preferenceValueId",
                        "parentPreferenceValueId",
                        "preferenceInstruction",
                    ],
                    include: [
                        {
                            model: preferenceTypes,
                            attributes: ["id", "name"],
                            required: false,
                        },
                        {
                            model: preferenceValues,
                            attributes: ["id", "value"],
                            required: false,
                        },
                    ],
                },
                {
                    model: bookingStatus,
                    attributes: ["id","title", "description"],
                },
                {
                    model: bookingHistory,
                    attributes: ["id", "date", "time", "createdAt"],
                    separate: true,
                    order: [
                        ["date", "DESC"],
                        ["time", "DESC"],
                        ["id", "DESC"],
                    ],
                    include: [
                        {
                            model: bookingStatus,
                            attributes: ["id", "title", "description"],
                        },
                    ],
                },
                {
                    model: zone,
                    attributes: ["id","name","zoneMinimumAmount","serviceCharge"],
                    include: [
                        {
                            model: units,
                            as: 'currencyUnitZ',
                            attributes: ["id", "name", "symbol", "type"],
                        }
                    ]
                },
                {
                    model: proofOfDeliveries,
                    attributes: ["id", "imgUpload", "noOfItems", "noOfBags", "note", "deliveryType", "createdAt", "updatedAt"],
                },
                {
                    model: tip,
                    as: 'tips',
                    attributes: ["id", "amount", "source", "paymentType", "paidAt", "createdAt"],
                    required: false,
                },
                {
                    model: billingDetails,
                    as: 'billingDetail',
                    attributes: ["id", "upfrontAmount", "discount", "total", "zoneAdminCommission", "serviceCharge", "categoryCharge", "pickupDriverEarning", "deliveryDriverEarning", "paymentStatus", "prepaidTipAmount", "creditAtBooking"],
                    required: false,
                },
                {
                    model: bookingAttempt,
                    as: 'attempts',
                    required: false,
                    attributes: [
                        'id',
                        'attemptType',
                        'attemptNumber',
                        'status',
                        'arrivedAt',
                        'completedAt',
                        'failedAt',
                        'feeAmount',
                        'feeCurrency',
                        'feeWaived',
                        'feeWaiveReason',
                        'unattendedMethod',
                        'failureReason',
                        'driverLateMinutes',
                    ],
                    order: [['id', 'DESC']],
                },
                {
                    model: policy,
                    as: "cancellationPolicyBookings",
                    attributes: ["id", "name", "type", "isActive", "isDefault", "description"],
                    required: false,
                    include: [
                        {
                            model: cancellationPolicyConfig,
                            as: "cancellationConfig",
                            attributes: [
                                "id",
                                "isActive",
                                "prePickupAbsoluteCurrency",
                                "prePickupAbsoluteAmount",
                                "prePickupPercentage",
                                "prePickupFreeChargeWindowMinutes",
                                "prePickupFirstCancellationLeniency",
                                "unprocessedAbsoluteCurrency",
                                "unprocessedAbsoluteAmount",
                                "unprocessedPercentage",
                                "unprocessedAfterPickupMinutes",
                                "unprocessedOrderValuePercentage",
                                "allowCancelUnprocessed",
                                "courtesyWindowDays",
                                "courtesyCapAmount",
                                "courtesyCount",
                                "customerLeniencyEnabled"
                            ],
                            required: false
                        }
                    ]
                },
                {
                    model: policy,
                    as: "noShowPolicyBookings",
                    attributes: ["id", "name", "type", "isActive", "isDefault", "description"],
                    required: false,
                    include: [
                        {
                            model: noShowPolicyConfig,
                            as: 'noShowConfig',
                            attributes: [
                                "id",
                                "enableForPickup",
                                "enableForDelivery",
                                "feeType",
                                "currency",
                                "pickupNoShowFee",
                                "deliveryNoShowFee",
                                "storageFeePerDay",
                                "percentageFee",
                                "graceMinutesOnSite",
                                "driverLateSLA",
                                "arrivalRadiusMeters",
                                "autoForgiveFirstNoShow",
                                "autoForgiveCount",
                                "autoForgivePeriod",
                                "requirePaymentAfterCap",
                                "perCustomerCap",
                                "capWindowDays",
                                "absoluteWaiverAmount",
                                "percentageWaiverAmount"
                            ],
                            required: false
                        }
                    ]
                }
            ].filter(Boolean),
        });
        if (!bookingFind) {
            throw new NotFoundError("No Booking Found");
        }

        const bookingPlain = bookingFind.toJSON ? bookingFind.toJSON() : bookingFind;

        // Ensure add-ons are always populated for selected services.
        // Some Sequelize nested include combinations can return empty hasMany arrays
        // despite rows existing, so we hydrate add-ons explicitly by selected service IDs.
        const selectedServices = Array.isArray(bookingPlain.customerSelectedServices)
            ? bookingPlain.customerSelectedServices
            : [];

        bookingPlain.customerSelectedServices =
            await hydrateBookingSelectedServiceAddOns(
                bookingPlain.id,
                selectedServices
            );

        bookingPlain.customerSelectedServices =
            await hydrateRepairItemsForBooking(
                dbModels,
                bookingPlain.id,
                bookingPlain.customerSelectedServices
            );

        const policySummaries = await buildCustomerBookingPolicySummaries(bookingPlain);

        const {
            cancellationPolicy,
            noShowPolicy,
            cancellationSummary,
            noShowSummary,
            rescheduleSummary,
            orderStatusContext,
        } = policySummaries;

        // Fetch saved card details from Stripe using the stored paymentMethodId
        let cardDetails = null;
        if (bookingPlain.paymentMethodId) {
            try {
                const paymentMethod = await paymentIntentGet(bookingPlain.paymentMethodId);
                if (paymentMethod && paymentMethod.card) {
                    cardDetails = {
                        brand: paymentMethod.card.brand,
                        last4: paymentMethod.card.last4,
                        expMonth: paymentMethod.card.exp_month,
                        expYear: paymentMethod.card.exp_year,
                        funding: paymentMethod.card.funding,
                        cardholderName: paymentMethod.billing_details?.name || null,
                    };
                }
            } catch (_) {
                // Non-blocking — card details are optional
            }
        }

        const servicesSubtotal = await sumActiveBookingServicesSubtotal(
            bookingPlain.id
        );

        const billing = bookingPlain.billingDetail || {};
        const tipAmount = bookingTipAmountFromTips(bookingPlain.tips);
        const extraTip = extraTipService.buildExtraTipPayload(bookingPlain, {
            canAdd: extraTipService.isCompletedStatus(bookingPlain.bookingStatusId),
        });
        const serviceFee =
            parseFloat(billing.serviceCharge) ||
            parseFloat(bookingPlain.zone?.serviceCharge) ||
            0;
        const minimumOrderPayment =
            parseFloat(billing.upfrontAmount) ||
            parseFloat(bookingPlain.zone?.zoneMinimumAmount) ||
            0;
        // The bill is in the booking zone's currency.
        const { currencySymbol, currencyCode: currency } = await zoneCurrency(
            bookingPlain.zoneId ?? bookingPlain.zone?.id
        );
        // A policy that names no currency of its own charges in the booking zone's
        // (the fee services do the same), so clients get the effective currency.
        const noShowCfg = bookingPlain.noShowPolicyBookings?.noShowConfig;
        if (noShowCfg && !noShowCfg.currency) noShowCfg.currency = currency;
        const cancelCfg = bookingPlain.cancellationPolicyBookings?.cancellationConfig;
        if (cancelCfg) {
            if (!cancelCfg.prePickupAbsoluteCurrency) cancelCfg.prePickupAbsoluteCurrency = currency;
            if (!cancelCfg.unprocessedAbsoluteCurrency) cancelCfg.unprocessedAbsoluteCurrency = currency;
        }

        const paymentSummary = enrichPaymentSummary(
            buildPaymentSummaryForBooking(bookingPlain.paymentType, {
                laundrySubtotal: servicesSubtotal,
                serviceFee,
                minimumOrderPayment,
                driverTip: tipAmount,
                prepaidDriverTip: billing.prepaidTipAmount,
                creditAtBooking: billing.creditAtBooking,
                discount: parseFloat(billing.discount || 0),
                currency,
                currencySymbol,
            }),
            {
                paymentType: bookingPlain.paymentType,
                balancePaymentMethod: bookingPlain.balancePaymentMethod,
                balanceCollectedVia: bookingPlain.balanceCollectedVia,
                billingPaymentStatus: billing.paymentStatus,
            }
        );

        // Unpaid fees from earlier orders that are on (or were paid with) this bill.
        await require('../outstandingFeeService').applyToPaymentSummary(paymentSummary, bookingPlain.id);
        await attachInvoiceBill(paymentSummary, bookingPlain.id);

        const failureCode = bookingPlain.lastPaymentFailureCode || null;
        const failureMessage = bookingPlain.lastPaymentFailureMessage || null;
        const paymentFailed =
            Boolean(failureCode) ||
            bookingPlain.autoChargeStatus === "failed" ||
            String(billing.paymentStatus || "").toLowerCase() === "failed";
        const paymentIssue = paymentFailed
            ? {
                  paymentFailed: true,
                  paymentFailureCode: failureCode,
                  paymentFailureReason: formatPaymentFailureReason(
                      failureCode,
                      failureMessage
                  ),
                  paymentFailureRawMessage: failureMessage,
                  paymentFailureAt: bookingPlain.lastPaymentFailureAt || null,
                  canUpdatePaymentMethod:
                      bookingPlain.paymentType === "card" &&
                      ![17, 19, 20, 21].includes(Number(bookingPlain.bookingStatusId)),
              }
            : {
                  paymentFailed: false,
                  paymentFailureCode: null,
                  paymentFailureReason: null,
                  paymentFailureRawMessage: null,
                  paymentFailureAt: null,
                  canUpdatePaymentMethod: false,
              };

        const hasInvoiceTotals =
            bookingPlain.invoiceStatus === "finalized" ||
            bookingPlain.invoiceStatus === "draft" ||
            servicesSubtotal > 0;

        let customerDeclaredServices = [];
        let agentAddedServices = [];
        try {
            customerDeclaredServices =
                await getFrozenCustomerDeclaredServices(bookingPlain.id);
        } catch (err) {
            console.warn(
                '[bookingDetailsById] customerDeclaredServices skipped:',
                err?.message || err
            );
        }
        try {
            agentAddedServices = await getAgentAddedServicesForCustomer(
                bookingPlain.id,
                customerDeclaredServices,
                bookingPlain.customerSelectedServices
            );
        } catch (err) {
            console.warn(
                '[bookingDetailsById] agentAddedServices skipped:',
                err?.message || err
            );
        }

        const proofOfDeliveriesList = Array.isArray(bookingPlain.proofOfDeliveries)
            ? bookingPlain.proofOfDeliveries
            : [];
        const pickupProofNote = extractProofNote(proofOfDeliveriesList, "pickUp");
        const deliveryProofNote = extractProofNote(proofOfDeliveriesList, "dropOff");

        const track = buildOrderTrackTimeline(bookingPlain);

        let bookingRepairItems = bookingPlain.repairItems || [];
        try {
            if (!Array.isArray(bookingRepairItems) || bookingRepairItems.length === 0) {
                bookingRepairItems = await getBookingRepairItems(bookingPlain.id);
            }
        } catch (err) {
            console.warn(
                '[bookingDetailsById] repairItems for item count skipped:',
                err?.message || err
            );
        }

        let refunds = {
            totalRefunded: 0,
            count: 0,
            isFullyRefunded: Number(bookingPlain.bookingStatusId) === 21,
            latest: null,
            history: [],
        };
        try {
            refunds = await getPublicRefundSummary(bookingPlain.id, {
                bookingStatusId: bookingPlain.bookingStatusId,
                refundableNow: paymentSummary?.amountDueNow,
            });
            refunds.isFullyRefunded =
                Number(bookingPlain.bookingStatusId) === 21 ||
                (refunds.totalRefunded > 0 &&
                    Number(paymentSummary?.amountDueNow || 0) <= 0.02 &&
                    refunds.totalRefunded + 0.02 >=
                        Number(paymentSummary?.orderSummary?.totalOrderAmount || 0));
        } catch (err) {
            console.warn(
                '[bookingDetailsById] refunds summary skipped:',
                err?.message || err
            );
        }

        const resultData = {
            ...bookingPlain,
            collectionImages: await getCollectionImagesSafe(bookingPlain.id, 'bookingDetailsById'),
            servicesSubtotal,
            invoiceGenerated: hasInvoiceTotals,
            customerDeclaredServices,
            agentAddedServices,
            totalItems: computePhysicalTotalItems({
                customerSelectedServices: bookingPlain.customerSelectedServices,
                customerDeclaredServices,
                repairItems: bookingRepairItems,
            }),
            paymentSummary,
            // New optional key (old apps ignore it): promotions on this booking, per item
            // original → after discount, and the customer message for the current state.
            promotionSummary: await bookingPromotionService
                .customerPromotionSummary(bookingPlain.id)
                .catch((err) => {
                    console.error(`[promotions] summary for booking ${bookingPlain.id} failed:`, err.message);
                    return null;
                }),
            paymentIssue,
            cardDetails,
            cancellationPolicy,
            noShowPolicy,
            cancellationSummary,
            noShowSummary,
            // New optional key (old apps ignore it): reschedule fee preview + fees on this order.
            rescheduleSummary,
            // New optional key: fees from this order the customer has not paid yet (or paid
            // later with another order), in plain words.
            unpaidFeesFromThisOrder: await (async () => {
                try {
                    const { fromThisOrder } = await require('../outstandingFeeService').forBooking(bookingPlain.id);
                    return fromThisOrder.map((f) => ({
                        id: f.id,
                        feeType: f.feeType,
                        feeTypeLabel: f.feeTypeLabel,
                        amount: f.amount,
                        currency: f.currency,
                        reason: f.reason,
                        status: f.status,
                        statusLabel: f.status === 'open'
                            ? (f.appliedBookingId && Number(f.appliedBookingId) === Number(bookingPlain.id)
                                ? 'Unpaid — added to this order\'s bill'
                                : f.appliedBookingId
                                ? 'Unpaid — added to your next order'
                                : 'Unpaid — will be added to your next order')
                            : f.status === 'collected'
                                ? (f.chargedAtTheTime
                                    ? 'Charged to your card'
                                    : Number(f.collectedBookingId) === Number(bookingPlain.id)
                                        ? 'Paid with this order'
                                        : `Paid with order #${f.collectedOrderTrackId || f.collectedBookingId}`)
                                : 'Waived',
                        paidWithOrderId: f.collectedBookingId,
                        paidWithOrderTrackId: f.collectedOrderTrackId,
                    }));
                } catch (_) {
                    return [];
                }
            })(),
            // New optional key: storage fee rules copied at booking (null = no storage fee).
            storagePolicy: await (async () => {
                try {
                    const storage = require('../storageFeeService');
                    let rules = storage.snapshotStorage(bookingPlain);
                    if (!rules && bookingPlain.policySnapshot === undefined) {
                        const row = await booking.findByPk(bookingPlain.id, { attributes: ['id', 'policySnapshot'], raw: true });
                        rules = storage.snapshotStorage(row);
                    }
                    if (!rules) return null;
                    return {
                        freeDays: rules.freeDays,
                        dailyFee: rules.dailyFee,
                        maxFee: rules.maxFee,
                        text: storage.describePolicy(rules, paymentSummary?.currencySymbol || ''),
                    };
                } catch (_) {
                    return null;
                }
            })(),
            orderStatusContext,
            pickupProofNote,
            deliveryProofNote,
            extraTip,
            refunds,
            trackTimeline: track.timeline,
            trackCurrentStatus: track.currentStatus,
            actionRequired: track.actionRequired,
        };

        if (hasInvoiceTotals) {
            const fullOrderTotal = paymentSummary.orderSummary.totalOrderAmount;
            resultData.subTotal = fullOrderTotal;
            resultData.orderAmount = fullOrderTotal;
            if (resultData.billingDetail) {
                resultData.billingDetail = {
                    ...resultData.billingDetail,
                    total: fullOrderTotal,
                    balanceDue: paymentSummary.amountDueNow,
                };
            }
        }

        delete resultData.cancellationPolicyBookings;
        delete resultData.noShowPolicyBookings;
        delete resultData.attempts;

        // On-hold items on this order, so the app can link to the On-Hold
        // screen (waiting -> On-Hold tab, otherwise Resolved). null when none.
        try {
            const held = await OnHoldConfirmation.findAll({
                where: { bookingId: bookingPlain.id },
                attributes: ['id', 'responseConformation', 'deleted'],
            });
            const state = onHoldCustomerState(bookingPlain.bookingStatusId, held.map((h) => h.toJSON()));
            resultData.onHold = state.total ? state : null;
        } catch (err) {
            console.warn('[bookingDetailsById] onHold skipped:', err?.message || err);
            resultData.onHold = null;
        }

        try {
            const recurringBookingService = require('./recurringBookingService');
            const recurringSummary =
                await recurringBookingService.getRecurringPlanSummaryForBooking(
                    bookingPlain.id
                );
            resultData.recurringPlan = recurringSummary.recurringPlan;
            resultData.isRecurring = recurringSummary.isRecurring;
        } catch (err) {
            console.warn(
                '[bookingDetailsById] recurringPlan skipped:',
                err?.message || err
            );
            resultData.recurringPlan = null;
            resultData.isRecurring = false;
        }

        return {
            message: "Customer Order Details Fetched",
            data: resultData
        };
    }

    /**
     * Dedicated customer track-order payload (detailed timeline).
     */
    async trackOrder(data) {
        const detail = await this.bookingDetailsById(data);
        const bookingData = detail?.data || {};

        return {
            message: "Order track timeline fetched",
            data: {
                id: bookingData.id,
                orderTrackId: bookingData.orderTrackId,
                bookingStatusId: bookingData.bookingStatusId,
                bookingStatus: bookingData.bookingStatus,
                collectionDate: bookingData.collectionDate,
                collectionTimeFrom: bookingData.collectionTimeFrom,
                collectionTimeTo: bookingData.collectionTimeTo,
                deliveryDate: bookingData.deliveryDate,
                deliveryTimeFrom: bookingData.deliveryTimeFrom,
                deliveryTimeTo: bookingData.deliveryTimeTo,
                pickupAddress: bookingData.pickupAddress,
                dropOffAddress: bookingData.dropOffAddress,
                pickupAttemptCount: bookingData.pickupAttemptCount,
                pickupRescheduleRequired: bookingData.pickupRescheduleRequired,
                deliveryAttemptCount: bookingData.deliveryAttemptCount,
                currentStatus: bookingData.trackCurrentStatus,
                actionRequired: bookingData.actionRequired,
                timeline: bookingData.trackTimeline || [],
            },
        };
    }

    /**
     * Get All Services
     * @returns {Object} - Result object with services data
     */
    async allServices(data = {}) {
        const rows = await service.findAll({
            where: { status: true },
            order: [['sortOrder', 'ASC']],
        });

        if (!rows || rows.length === 0) {
            throw new NotFoundError("No Services Found");
        }

        let serviceData = rows.map((row) => {
            const plain = row.toJSON ? row.toJSON() : row;
            return {
                ...plain,
                numberOfBags: Boolean(plain.numberOfBags),
                numberOfItems: Boolean(plain.numberOfItems),
                washBleedDisclaimerEnabled: Boolean(plain.washBleedDisclaimerEnabled),
            };
        });

        const catalogZoneId = await zoneCatalogService.resolveCatalogZoneId(data);
        if (catalogZoneId) {
            serviceData = await zoneCatalogService.filterEnabledServices(
                serviceData,
                catalogZoneId
            );
            // Premium (badge) services only where a shop in the zone offers them.
            serviceData = await hidePremiumServicesWithoutShop(serviceData, catalogZoneId);
        }

        return {
            message: "All Services",
            data: { serviceData },
        };
    }

    /**
     * Add-on services for the customer's price estimate (registered or guest).
     * Same list and prices the shop app gets (GET /agent/getAllAddOnServices):
     * active add-ons in active add-on categories, the zone's on/off and price
     * overrides, offers. The zone comes from zoneId or lat/lng, as serviceDetail.
     */
    async addOnServicesForEstimate(data = {}) {
        const { lat, lng, zoneId: requestedZoneId } = data;
        const catalogZoneId = await zoneCatalogService.resolveCatalogZoneId({
            lat,
            lng,
            zoneId: requestedZoneId,
        });
        const rows = await addOnServicesService.getAllAddOnServices({
            activeOnly: true,
            zoneId: catalogZoneId,
        });
        // DECIMAL columns can come back as text (MariaDB on stage/live).
        const money = (v) => {
            if (v === null || v === undefined || v === '') return null;
            const n = Number(v);
            return Number.isFinite(n) ? n : null;
        };
        const addOns = (rows || []).map((row) => ({
            id: row.id,
            name: row.name,
            price: money(row.price) ?? 0,
            addOnCategoryId: row.addOnCategoryId ?? null,
            category: row.category
                ? { id: row.category.id, name: row.category.name, status: row.category.status }
                : null,
            subCategoryIds: Array.isArray(row.subCategoryIds) ? row.subCategoryIds : [],
            originalPrice: money(row.originalPrice),
            saving: money(row.saving),
            hasDiscount: Boolean(row.hasDiscount),
            appliedDiscount: row.appliedDiscount ?? null,
        }));
        return {
            message: 'Add-on services',
            data: { addOns, catalogZoneId, pricesFinal: Boolean(catalogZoneId) },
        };
    }

    /**
     * Get Service Detail by ID
     * @param {Object} data - Request data
     * @returns {Object} - Result object with service details
     */
    async serviceDetail(data = {}) {
        const { lat, lng, zoneId: requestedZoneId } = data;
        const activeServices = await service.findAll({
            where: { status: true },
            attributes: [
                'id',
                'name',
                'status',
                'image',
                'badgeText',
                'description',
                'timeRequired',
                'pricingBasis',
                'numberOfBags',
                'numberOfItems',
                'washBleedDisclaimerEnabled',
            ],
            order: [['sortOrder', 'ASC']],
        });

        if (!activeServices || activeServices.length === 0) {
            throw new NotFoundError('No Service Details Found');
        }

        const result = [];
        const catalogZoneId = await zoneCatalogService.resolveCatalogZoneId({
            lat,
            lng,
            zoneId: requestedZoneId,
        });

        // Premium (badge) services only where a shop in the zone offers them.
        const visibleServices = await hidePremiumServicesWithoutShop(
            activeServices,
            catalogZoneId
        );

        // Every service's categories in two queries, and the zone's pricing data once
        // (it used to be loaded for each service: about 12 queries per service).
        const [categoryTrees, overlay] = await Promise.all([
            serviceManagementService.getServiceCategoriesDataForServices(
                visibleServices.map((svc) => svc.id)
            ),
            zoneCatalogService.loadServiceCategoriesOverlay(catalogZoneId),
        ]);

        for (const svc of visibleServices) {
            const serviceCategoriesData =
                await zoneCatalogService.applyToServiceCategoriesData(
                    categoryTrees.get(Number(svc.id)) || [],
                    catalogZoneId,
                    svc.id,
                    overlay
                );

            if (!serviceCategoriesData.length) {
                continue;
            }

            result.push({
                serviceId: svc.id,
                service: {
                    id: svc.id,
                    name: svc.name || '',
                    status: svc.status,
                    image: svc.image || null,
                    badgeText: svc.badgeText || null,
                    description: svc.description || null,
                    turnAroundTime: svc.timeRequired || null,
                    pricingBasis: svc.pricingBasis || null,
                    numberOfBags: Boolean(svc.numberOfBags),
                    numberOfItems: Boolean(svc.numberOfItems),
                    washBleedDisclaimerEnabled: Boolean(svc.washBleedDisclaimerEnabled),
                },
                categories: serviceCategoriesData.map((row) => ({
                    categoryId: row.categoryId,
                    category: {
                        id: row.category.id,
                        name: row.category.name || '',
                        status: true,
                        image: null,
                        description: row.category.description || null,
                    },
                    subCategories: (row.category.subCategories || []).map(
                        (subCat) => {
                            const plainSubCat = subCat.toJSON
                                ? subCat.toJSON()
                                : subCat;
                            return {
                                id: plainSubCat.id,
                                name: plainSubCat.name,
                                status: plainSubCat.status,
                                price: plainSubCat.price,
                                unitCount: plainSubCat.unitCount ?? null,
                                description: plainSubCat.description || null,
                                // Same offer details the shop app shows (price above is already the offer price).
                                originalPrice: plainSubCat.originalPrice ?? null,
                                saving: plainSubCat.saving ?? null,
                                hasDiscount: Boolean(plainSubCat.hasDiscount),
                                appliedDiscount: plainSubCat.appliedDiscount ?? null,
                            };
                        }
                    ),
                })),
            });
        }

        if (result.length === 0) {
            throw new NotFoundError('No Service Details Found');
        }

        // Currency of the prices above: the zone whose catalogue was applied
        // (catalogZoneId — the requested zone, or the zone of the customer's coordinates).
        // Browsing without a zone (before an address is set, or outside coverage) shows the
        // master catalogue (pricesFinal: false). Those prices carry a currency only when
        // every active zone shares one; otherwise none — never "the first active zone's".
        const { currencyCode, currencySymbol } = catalogZoneId
            ? await zoneCurrency(catalogZoneId)
            : await resolveDisplayCurrency({});
        const currency = { name: currencyCode, symbol: currencySymbol };

        return {
            message: 'Service Details',
            data: {
                serviceData: result,
                currency,
                catalogZoneId,
                pricesFinal: Boolean(catalogZoneId),
            },
        };
    }

    /**
     * Get Customer Addresses
     * @param {Object} data - Request data
     * @param {string} data.userId - User ID
     * @returns {Object} - Result object with customer addresses
     */
    async customerAddresses(data) {
        const { userId } = data;

        const customerAddresses = await addressDb.findAll({
            where: {
                userId: userId,
                isDefault: true,
            },
            attributes: [
                "id",
                "title",
                "streetAddress",
                "province",
                "district",
                "addressType",
                "lat",
                "lng"
            ],
        });

        if (!customerAddresses || customerAddresses.length === 0) {
            throw new NotFoundError("No Customer Addresses Found");
        }

        return {
            message: "Customer Addresses",
            data: customerAddresses
        };
    }

    /**
     * Fetch Zone and Charges
     * @param {Object} data - Request data
     * @param {string} data.lat - Latitude
     * @param {string} data.lng - Longitude
     * @returns {Object} - Result object with zone and charge information
     */
    async fetchZoneAndCharges(data) {
        const { lat, lng, subCategoryIds, addOnServiceIds, repairOptionIds } = data;

        console.log("=== Fetch Zone and Charges ===");
        console.log("Coordinates:", { lat, lng });

        if (!lat || !lng) {
            throw new ValidationError("Latitude and Longitude are required");
        }

        // Validate coordinates
        const numLat = parseFloat(lat);
        const numLng = parseFloat(lng);
        
        if (isNaN(numLat) || isNaN(numLng)) {
            throw new ValidationError("Invalid latitude or longitude values");
        }

        if (numLat < -90 || numLat > 90) {
            throw new ValidationError("Latitude must be between -90 and 90");
        }

        if (numLng < -180 || numLng > 180) {
            throw new ValidationError("Longitude must be between -180 and 180");
        }

        const zoneData = await findZones(numLat, numLng);

        if (!zoneData || zoneData.length === 0) {
            throw new NotFoundError(
                "No active zone found for the provided coordinates. Please ensure:\n" +
                "1. The zone exists and status is set to true\n" +
                "2. The zone's city and country are not deleted\n" +
                "3. The coordinates are within the zone's polygon boundaries"
            );
        }

        let zoneId = zoneData[0].id;
        let zoneName = zoneData[0].name;
        let zoneUpfrontAmount = zoneData[0].zoneMinimumAmount;
        let zoneSeviceCharge = zoneData[0].serviceCharge;
        let cityId = zoneData[0].city.id;
        let cityName = zoneData[0].city.name;
        let countryId = zoneData[0].city.country.id;
        let countryName = zoneData[0].city.country.name;
        let ianaTimeZone = zoneData[0].city.country.ianaTimeZone || null;
        let currencyUnitId = zoneData[0].currencyUnitId;
        let currencyUnit = zoneData[0].currencyUnitZ;

        console.log("Zone found successfully:", { zoneId, zoneName, cityName, countryName, currency: currencyUnit?.name });

        const zoneCatalogService = require("../Admin/zoneCatalogService");
        let cart = null;
        if (subCategoryIds || addOnServiceIds || repairOptionIds) {
            cart = await zoneCatalogService.repriceCart(zoneId, {
                subCategoryIds,
                addOnServiceIds,
                repairOptionIds,
            });
        }

        return {
            message: "Zone and Charges",
            data: { 
                zoneId, 
                zoneName,
                zoneUpfrontAmount, 
                zoneSeviceCharge, 
                cityId,
                cityName,
                countryId,
                countryName,
                ianaTimeZone,
                operationalTimeZone: ianaTimeZone,
                currencyUnitId,
                currency: currencyUnit ? {
                    id: currencyUnit.id,
                    name: currencyUnit.name,
                    symbol: currencyUnit.symbol
                } : null,
                cart,
            }
        };
    }

    /**
     * Create Setup Intent Using Stripe
     * @param {Object} data - Request data
     * @param {string} data.customerId - Stripe customer ID
     * @returns {Object} - Result object with setup intent data
     * 
     * NOTE: Setup Intent is used to save payment method without charging.
     * Payment will be charged later when booking reaches laundry shop (status 8).
     */
    async createIntentUsingStripe(data) {
        const { userId } = data;

        if (!userId) {
            throw new ValidationError("Authenticated user is required");
        }

        // Resolve the Stripe customer from the authenticated user — never trust a
        // client-sent customerId. Created the first time a user pays (sign-up does
        // not create one), via the single concurrency-safe creation point.
        const user = await users.findByPk(userId, { attributes: ['id'] });
        if (!user) {
            throw new ValidationError("User not found");
        }
        const customerId = await ensureStripeCustomer(user.id);

        console.log("Creating setup intent for customer:", customerId);

        // Create Setup Intent instead of Payment Intent
        const setupIntent = await createSetupIntent(customerId);
        console.log("🚀 ~ createIntentUsingStripe ~ setup intent created:", setupIntent.id);

        let ephemeralKeySecret = null;
        try {
            const ephemeralKey = await createEphemeralKey(customerId);
            ephemeralKeySecret = ephemeralKey.secret;
        } catch (ekErr) {
            console.warn(
                "[createIntentUsingStripe] ephemeral key failed (saved cards may be hidden):",
                ekErr.message
            );
        }

        let intentData = {
            setupIntentId: setupIntent.id,
            clientSecret: setupIntent.client_secret,
            customerId: customerId,
            ephemeralKeySecret,
            status: setupIntent.status
        };

        return {
            message: "Setup Intent Created - Card will be saved without charging",
            data: intentData
        };
    }

    /**
     * Get On-Hold Bookings
     * @param {Object} data - Request data
     * @param {string} data.bookingId - Booking ID
     * @returns {Object} - Result object with on-hold bookings data
     */
    async getOnHoldBookings(data) {
        const { bookingId, customerId, includeAnswered } = data;

        if (!bookingId) {
            throw new ValidationError("Booking ID is required");
        }

        const bookingRow = await booking.findByPk(bookingId, {
            attributes: ["id", "customerId"],
        });
        if (!bookingRow || Number(bookingRow.customerId) !== Number(customerId)) {
            throw new NotFoundError("No on-hold bookings found");
        }

        // Only the items still waiting for the customer's answer (an earlier
        // hold on the same order is already answered or handled).
        // With ?include=all (resolved orders) every item comes back, with the
        // customer's answer, so the app can show what was decided.
        const onHoldBookings = await OnHoldConfirmation.findAll({
            where: includeAnswered
                ? { bookingId: bookingId }
                : {
                    bookingId: bookingId,
                    responseConformation: false,
                    deleted: false,
                },
            include: [
                {
                    model: service,
                    attributes: ['id', 'name'],
                    paranoid: false,
                },
                {
                    model: subCategories,
                    attributes: ['id', 'name', 'price', 'unitCount'],
                    paranoid: false,
                }
            ],
            attributes: [
                ...(includeAnswered
                    ? ['id', 'onHoldImg', 'description', 'customerResponse', 'noOfItems', 'serviceId', 'subCategoryId',
                        'responseConformation', 'deleted', 'customerNote', 'returnReasonCode', 'createdAt', 'respondedAt', 'resolvedAt']
                    : ['id', 'onHoldImg', 'description', 'customerResponse', 'noOfItems', 'serviceId', 'subCategoryId']),
                'targetServiceRowId', 'targetLineNum', 'targetSignature', 'targetRepairItemId', 'targetChosenBy', 'removeAddOnIds',
                'targetPieceNo',
            ],
        });

        if (!onHoldBookings || onHoldBookings.length === 0) {
            throw new NotFoundError("No on-hold bookings found");
        }

        // Show the price the shop charged on this invoice, not the catalog
        // price (the shop can price an item differently).
        const invoiceLines = await customerSelectedService.findAll({
            where: { bookingId, status: true },
            attributes: ["serviceId", "subCategoryId", "categoryPrice"],
        });
        const unitPriceByKey = new Map();
        for (const line of invoiceLines) {
            const price = Number(line.categoryPrice);
            const key = `${line.serviceId}:${line.subCategoryId}`;
            if (Number.isFinite(price) && price > 0 && !unitPriceByKey.has(key)) {
                unitPriceByKey.set(key, price);
            }
        }
        const rows = onHoldBookings.map((row) => {
            const json = row.toJSON();
            const price = unitPriceByKey.get(`${row.serviceId}:${row.subCategoryId}`);
            if (price != null && json.subCategory) {
                json.subCategory.price = price.toFixed(2);
            }
            return json;
        });

        // Which invoice line each hold is about, and the other lines of the same item
        // (the customer can say which one to send back when there are several).
        await require('../Agent/onHoldLineTargetService').attachLineInfo(Number(bookingId), rows);
        for (const r of rows) delete r.targetSignature;

        // Prices on the on-hold items are in the booking's (zone's) currency.
        const { currencyCode, currencySymbol } = await bookingCurrency(bookingId);
        return {
            message: "On-hold bookings retrieved successfully",
            data: { onHoldBookings: rows, currency: { code: currencyCode, symbol: currencySymbol } }
        };
    }

    /**
     * Update Customer Response for On Hold Booking
     * @param {Object} data - Request data
     * @param {Array} data.responses - Array of response objects
     *   ({ onHoldId, customerResponse: true = keep / false = remove, note? })
     * @param {string} data.bookingId - Booking ID
     * @param {number} data.customerId - Logged-in customer
     * @returns {Object} - Result object with updated responses
     */
    async updateCustomerResponseForOnHoldBooking(data) {
        const { responses, bookingId, customerId } = data;

        if (!Number.isInteger(bookingId)) {
            throw new ValidationError("bookingId must be an integer");
        }

        if (!Array.isArray(responses) || responses.length === 0) {
            throw new ValidationError("responses must be a non-empty array");
        }

        // Validate all items first (a return may carry a reason: utils/onHoldReturnReasons.js)
        const { cleanReturnReason, returnReasonLabel } = require('../../utils/onHoldReturnReasons');
        const reasons = new Map();
        for (const r of responses) {
            const { customerResponse, onHoldId, note } = r ?? {};
            if (typeof customerResponse !== "boolean") {
                throw new ValidationError("customerResponse must be boolean for each response");
            }
            if (!Number.isInteger(onHoldId)) {
                throw new ValidationError("onHoldId must be an integer for each response");
            }
            if (note != null && typeof note !== "string") {
                throw new ValidationError("note must be a string when provided");
            }
            try {
                reasons.set(onHoldId, cleanReturnReason({
                    keep: customerResponse,
                    code: r.returnReason,
                    note,
                }));
            } catch (err) {
                throw new ValidationError(err.message);
            }
        }

        const bookingFind = await booking.findOne({
            where: { id: bookingId },
            include: [
                {
                    model: addressDb,
                    as: "laundryShop",
                    attributes: ["id", "userId"],
                },
            ],
        });
        if (!bookingFind || Number(bookingFind.customerId) !== Number(customerId)) {
            throw new NotFoundError("Booking not found");
        }
        if (Number(bookingFind.bookingStatusId) !== 18) {
            throw new ValidationError("This order is not waiting for your answer");
        }

        const updatedResponses = [];

        for (const { customerResponse, onHoldId, note, targetServiceRowId, targetLineNum, targetRepairItemId, removeAddOnIds } of responses) {
            const onHoldBooking = await OnHoldConfirmation.findOne({
                where: { id: onHoldId, bookingId }
            });

            if (!onHoldBooking) {
                throw new NotFoundError(`On-hold booking not found for onHoldId: ${onHoldId}`);
            }
            // Already handled by the shop in an earlier hold: leave it as it is.
            if (onHoldBooking.deleted) {
                continue;
            }

            // Sending it back: the customer may say which line it is (when the item is on
            // the invoice more than once) and which partial add-ons go with it.
            if (customerResponse === false && (targetServiceRowId != null || removeAddOnIds != null)) {
                try {
                    await require('../Agent/onHoldLineTargetService').setHoldTarget(
                        onHoldBooking,
                        { targetServiceRowId, targetLineNum, targetRepairItemId, removeAddOnIds },
                        'customer'
                    );
                } catch (err) {
                    if (err.code) throw new ValidationError(err.message);
                    throw err;
                }
            }

            onHoldBooking.customerResponse = customerResponse;   // true = keep, false = remove
            onHoldBooking.responseConformation = true;
            // Why it goes back uncleaned (none when kept).
            onHoldBooking.returnReasonCode = reasons.get(onHoldId)?.code || null;
            onHoldBooking.respondedAt = new Date();

            // The customer's note has its own column, so the shop's issue text
            // (description, 255 chars) is never cut or overwritten.
            const trimmedNote = typeof note === "string" ? note.trim().slice(0, 2000) : "";
            if (trimmedNote) {
                onHoldBooking.customerNote = trimmedNote;
            }

            await onHoldBooking.save();

            updatedResponses.push({
                id: onHoldBooking.id,
                bookingId: onHoldBooking.bookingId,
                customerResponse: onHoldBooking.customerResponse,
                returnReason: onHoldBooking.returnReasonCode,
                returnReasonLabel: returnReasonLabel(onHoldBooking.returnReasonCode),
                updatedAt: onHoldBooking.updatedAt
            });
        }

        // The order goes back to the shop only when every on-hold item is answered.
        const stillWaiting = await OnHoldConfirmation.count({
            where: { bookingId, responseConformation: false, deleted: false },
        });
        if (stillWaiting > 0) {
            return {
                message: "Response saved. Please answer the remaining on-hold item(s)",
                data: {
                    updatedResponses,
                    bookingStatusId: 18
                }
            };
        }

        // Mark booking as customer-responded so agentIssueResolved can proceed.
        const { date: currentDate, time: currentTime } = this._getWallClockDateTime(
            await resolveBookingOperationalTimeZone(bookingFind)
        );

        await booking.update(
            { bookingStatusId: 22 },
            { where: { id: bookingId } }
        );

        await bookingHistory.create({
            bookingId,
            bookingStatusId: 22,
            date: currentDate,
            time: currentTime
        });

        // Let the shop know the order is back with them.
        const shopUserId = bookingFind.laundryShop?.userId;
        if (shopUserId) {
            const { sendNotification } = require('../../utils/notification');
            const { onHoldAnswerSummary } = require('../../utils/onHoldSummary');
            let body = `Order ${bookingFind.orderTrackId || bookingId}: the customer has answered the on-hold item(s)`;
            try {
                const answered = await OnHoldConfirmation.findAll({
                    where: { bookingId, deleted: false },
                    include: [
                        { model: service, attributes: ['id', 'name'], paranoid: false, required: false },
                        { model: subCategories, attributes: ['id', 'name'], paranoid: false, required: false },
                    ],
                    order: [['id', 'ASC']],
                });
                body = onHoldAnswerSummary(answered, bookingFind.orderTrackId || bookingId);
            } catch (err) {
                console.warn('[onHold] answer summary failed:', err?.message || err);
            }
            sendNotification(
                shopUserId,
                "Customer answered on-hold items",
                body,
                { bookingId: String(bookingId), type: "on_hold_response" }
            );
        }

        return {
            message: "Customer responses updated successfully",
            data: {
                updatedResponses,
                bookingStatusId: 22
            }
        };
    }

    /**
     * Get On-Hold Bookings for Customer
     * @param {Object} data - Request data
     * @param {string} data.customerId - Customer ID
     * @returns {Object} - Result object with on-hold bookings data
     */
    async getOnHoldBookingsForCustomer(data) {
        const { customerId, includeResolved } = data;

        if (!customerId) {
            throw new ValidationError("Customer ID is required");
        }

        if (includeResolved) {
            return this._onHoldBookingsWithResolved(customerId);
        }

        const onHoldBookings = await booking.findAll({
            where: {
                customerId: customerId,
                bookingStatusId: 18,
            },
            include: [
                {
                    model: OnHoldConfirmation,
                    required: false,
                    where: { responseConformation: false, deleted: false },
                    attributes: ['id', 'onHoldImg', 'description', 'customerResponse', 'noOfItems']
                }
            ],
            attributes: ["id", "zoneId", "orderAmount", "orderTrackId", "collectionDate", "collectionTimeFrom", "collectionTimeTo", "deliveryDate", "deliveryTimeFrom", "deliveryTimeTo", "driverInstructionOptions", "driverInstructionOptions1"],
        });

        if (!onHoldBookings || onHoldBookings.length === 0) {
            throw new NotFoundError("No on-hold bookings found for this customer");
        }

        // Each order's amounts are in its own zone's currency.
        const rows = await Promise.all(onHoldBookings.map(async (b) => {
            const { currencyCode, currencySymbol } = await zoneCurrency(b.zoneId);
            return { ...b.toJSON(), currency: { code: currencyCode, symbol: currencySymbol } };
        }));
        return {
            message: "On-hold bookings retrieved successfully",
            data: { onHoldBookings: rows }
        };
    }

    /**
     * Every order of this customer that ever had an item put on hold: the ones
     * still waiting for an answer and the resolved ones (answered, taken off by
     * the shop, or the order has moved on). Newest hold first. Apps that ask
     * for ?include=resolved get this; older apps keep the waiting-only list.
     */
    async _onHoldBookingsWithResolved(customerId) {
        const rows = await booking.findAll({
            where: { customerId },
            include: [
                {
                    model: OnHoldConfirmation,
                    required: true,
                    attributes: ['id', 'onHoldImg', 'description', 'customerResponse', 'noOfItems',
                        'responseConformation', 'deleted', 'createdAt', 'respondedAt', 'resolvedAt'],
                    include: [
                        { model: service, attributes: ['id', 'name'], paranoid: false, required: false },
                        { model: subCategories, attributes: ['id', 'name'], paranoid: false, required: false },
                    ],
                },
            ],
            attributes: ["id", "zoneId", "bookingStatusId", "orderAmount", "orderTrackId", "collectionDate", "collectionTimeFrom", "collectionTimeTo", "deliveryDate", "deliveryTimeFrom", "deliveryTimeTo", "driverInstructionOptions", "driverInstructionOptions1"],
        });

        if (!rows || rows.length === 0) {
            throw new NotFoundError("No on-hold bookings found for this customer");
        }

        const out = await Promise.all(rows.map(async (b) => {
            const json = b.toJSON();
            const items = json.OnHoldConfirmations || [];
            const state = onHoldCustomerState(json.bookingStatusId, items);
            const lastHeldAt = items.reduce((max, c) => {
                const t = c.createdAt ? new Date(c.createdAt).getTime() : 0;
                return t > max ? t : max;
            }, 0);
            // Waiting orders list only the items still needing an answer, as before.
            const shown = state.waiting
                ? items.filter((c) => !(c.responseConformation === true || c.responseConformation === 1)
                    && !(c.deleted === true || c.deleted === 1))
                : items;
            const { currencyCode, currencySymbol } = await zoneCurrency(json.zoneId);
            return {
                ...json,
                OnHoldConfirmations: shown,
                resolved: state.resolved,
                waitingItems: state.waitingItems,
                // "Dry Clean · Trousers: Colour may run (+2 more)"
                // Resolved orders count the items the shop took off too.
                itemsSummary: summarizeOnHold((state.waiting ? shown : items).map((c) => ({ ...c, deleted: false }))),
                lastHeldAt: lastHeldAt ? new Date(lastHeldAt).toISOString() : null,
                currency: { code: currencyCode, symbol: currencySymbol },
            };
        }));
        out.sort((a, b) => String(b.lastHeldAt || '').localeCompare(String(a.lastHeldAt || '')));
        return {
            message: "On-hold bookings retrieved successfully",
            data: { onHoldBookings: out }
        };
    }

    /**
     * Get Home Screen Config
     * Returns the 4 info cards shown on the customer home screen:
     * Delivery window, Minimum order amount, Service fee, No-show fee
     * @returns {Object} homeConfig data
     */
    async getHomeConfig(data = {}) {
        const { lat, lng } = data;

        // The fees are the zone's, so there is no answer without a location. The
        // codes (in `data.code`) let the app tell "set your address to see the fees"
        // apart from "we don't serve this area yet" without reading the message.
        if (lat === undefined || lat === null || lng === undefined || lng === null) {
            throw new ValidationError("Latitude and Longitude are required", {
                code: HOME_CONFIG_ERROR.LOCATION_REQUIRED,
            });
        }

        const parsedLat = parseFloat(lat);
        const parsedLng = parseFloat(lng);
        if (Number.isNaN(parsedLat) || Number.isNaN(parsedLng)) {
            throw new ValidationError("Latitude and Longitude must be valid numbers", {
                code: HOME_CONFIG_ERROR.LOCATION_REQUIRED,
            });
        }

        // Resolve zone from the given customer coordinates
        const matchedZones = await findZones(parsedLat, parsedLng);
        const activeZone = Array.isArray(matchedZones) ? matchedZones[0] : matchedZones;
        if (!activeZone) {
            throw new NotFoundError("No active zone found for the provided coordinates", {
                code: HOME_CONFIG_ERROR.ZONE_NOT_SERVED,
            });
        }

        const activeZoneId = activeZone?.id ?? null;
        const now = new Date();

        const zonePolicyWhere = (type) => ({
            type,
            isActive: true,
            ...(activeZoneId !== null ? { zoneId: activeZoneId } : {}),
            [Op.and]: [
                {
                    [Op.or]: [
                        { effectiveFrom: null },
                        { effectiveFrom: { [Op.lte]: now } }
                    ]
                },
                {
                    [Op.or]: [
                        { effectiveTo: null },
                        { effectiveTo: { [Op.gte]: now } }
                    ]
                }
            ]
        });

        const [defaultNoShowPolicy, defaultCancellationPolicy] = await Promise.all([
            policy.findOne({
                where: zonePolicyWhere('no_show'),
                attributes: ['id', 'name'],
                include: [{
                    model: noShowPolicyConfig,
                    as: 'noShowConfig',
                    attributes: ['pickupNoShowFee', 'deliveryNoShowFee', 'useUnifiedFee', 'currency']
                }],
                order: [['isDefault', 'DESC'], ['effectiveFrom', 'DESC'], ['createdAt', 'DESC']]
            }),
            policy.findOne({
                where: zonePolicyWhere('cancellation'),
                attributes: ['id', 'name'],
                include: [{
                    model: cancellationPolicyConfig,
                    as: 'cancellationConfig',
                    attributes: ['prePickupAbsoluteAmount', 'prePickupAbsoluteCurrency', 'prePickupPercentage']
                }],
                order: [['isDefault', 'DESC'], ['effectiveFrom', 'DESC'], ['createdAt', 'DESC']]
            })
        ]);

        // Zone amounts are in the zone's currency; a policy fee is in its own currency
        // when the policy names one (NULL = the zone's), so it is labelled with that.
        const { currencySymbol: currency } = await zoneCurrency(activeZone?.id);
        await warmCurrencySymbols();
        const policySymbol = (code) => (code ? currencySymbolOf(code).trim() : currency);

        // Delivery: there is no delivery fee in the platform, so it is free; the window is
        // the fastest turnaround among the services offered in this zone (their stated
        // upper bound), null when no service states one.
        const disabledServiceIds = (await dbModels.zoneServiceOverride.findAll({
            where: { zoneId: activeZone.id, isEnabled: false },
            attributes: ['serviceId'],
            raw: true,
        })).map((r) => Number(r.serviceId));
        const offeredServices = await dbModels.service.findAll({
            where: { status: true },
            attributes: ['id', 'timeRequired'],
            raw: true,
        });
        const turnaroundHours = offeredServices
            .filter((svc) => !disabledServiceIds.includes(Number(svc.id)))
            .map((svc) => parseTimeRequiredHours(svc.timeRequired))
            .filter((h) => h != null);
        const fastestHours = turnaroundHours.length ? Math.min(...turnaroundHours) : null;
        const minOrder = activeZone?.zoneMinimumAmount ?? null;
        const serviceFee = activeZone?.serviceCharge ?? null;

        // Headline fees: the pickup no-show fee (the unified fee when one is set) and
        // the pre-pickup cancellation fee.
        const noShowFee = defaultNoShowPolicy?.noShowConfig?.pickupNoShowFee ?? null;
        const cancellationFee =
            defaultCancellationPolicy?.cancellationConfig?.prePickupAbsoluteAmount ?? null;

        return {
            message: "Home config fetched successfully",
            data: {
                delivery: {
                    label: "Delivery",
                    value: fastestHours == null ? "Free" : `Free ${fastestHours}h`,
                    isFree: true,
                    windowHours: fastestHours
                },
                minOrder: {
                    label: "Min. Order",
                    value: minOrder,
                    currency
                },
                serviceFee: {
                    label: "Service Fee",
                    value: serviceFee,
                    currency
                },
                noShowFee: {
                    label: "No-Show Fee",
                    value: noShowFee,
                    currency: policySymbol(defaultNoShowPolicy?.noShowConfig?.currency)
                },
                cancellationFee: {
                    label: "Cancellation Fee",
                    value: cancellationFee,
                    currency: policySymbol(defaultCancellationPolicy?.cancellationConfig?.prePickupAbsoluteCurrency)
                },
                zone: {
                    id: activeZone.id,
                    name: activeZone.name
                }
            }
        };
    }

    /**
    * ALl ORder Status
    * @param {Object} data - Request data
    * @returns {Object} - Result object with all order status
    */
    async allOrderStatus() {
        const allOrderStatuses = await bookingStatus.findAll({
            attributes:['id','title','description']
        });
        if (!allOrderStatuses || allOrderStatuses.length === 0) {
            throw new NotFoundError("No Order Statuses Found");
        }

        return {
            message: "All Order Statuses",
            data: allOrderStatuses
        };
    }
}

/** `data.code` of the getHomeConfig errors (stable; the app keys its message on them). */
const HOME_CONFIG_ERROR = Object.freeze({
    LOCATION_REQUIRED: 'LOCATION_REQUIRED',
    ZONE_NOT_SERVED: 'ZONE_NOT_SERVED',
});

const customerOrderService = new CustomerOrderService();
customerOrderService.HOME_CONFIG_ERROR = HOME_CONFIG_ERROR;
customerOrderService.bookingEventSentCheckTheShops = bookingEventSentCheckTheShops;
customerOrderService.findPreferredShopForCustomer = findPreferredShopForCustomer;
customerOrderService.notifyPreferredShopOnly = notifyPreferredShopOnly;
customerOrderService.routePendingBooking = routePendingBooking;
customerOrderService.alertAdminNoShopOnce = alertAdminNoShopOnce;
module.exports = customerOrderService;
