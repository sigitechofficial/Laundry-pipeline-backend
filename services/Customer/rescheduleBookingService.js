require('dotenv').config();
const {
    booking,
    bookingHistory,
    users,
    addressDb,
    agentSelectServices,
    bussinessInformation,
    billingDetails,
    customerSelectedService,
    bookingPreference,
    serviceWithPreferences,
    preferenceValues,
    service,
    categories,
    subCategories,
    zone,
    bookingReschedule,
    bookingAttempt
} = require('../../models');
const { Op } = require('sequelize');
const { snapshotPolicy } = require('../../utils/bookingPolicyAttach');
const moment = require('moment-timezone');
const { assertDeliveryMeetsTurnaround } = require('../../utils/turnaroundTime');
const {
    STATUS_AFTER_TRIP,
    isPostPickupRescheduleStatus,
    activeTrip,
    tripEndedBy,
    reschedulePhaseName,
} = require('../../utils/reschedulePhase');
const { driverLateness } = require('../shared/driverLatenessService');
const { RESCHEDULE_ON_THE_ROAD_CODE, notifyTripEndedByCustomer } = require('../../utils/tripEndedNotify');
const {
    ValidationError,
    NotFoundError,
    ConflictError
} = require('../../middlewares/universalErrorHandler');
const { sendEvent } = require('../../socket_io');
const { chargeOffSession } = require('../../controllers/stripe');
const { buildStripeChargePresentation } = require('../../utils/stripePaymentMetadata');
const { zoneCurrencyCode } = require('../../utils/zoneCurrency');
const { isShopOpenNow, isAnyShopOpenInZone, isPlatformOpenNow, isShopEligibleForBroadcast } = require('../../utils/shopWorkingHours');
const { getOrderExpireTime } = require('../../utils/bookingTimeZone');
const {
    getCountryContextFromZoneId,
    resolveBookingOperationalTimeZone,
} = require('../../utils/countryTimeZone');
const { getAfterHoursOrderExpireTime } = require('../../utils/afterHoursBooking');
const { sendNotification } = require('../../utils/notification');
const activePoliciesService = require('../Admin/activePoliciesService');
const zoneCatalogService = require('../Admin/zoneCatalogService');

// Booking status IDs relevant to failed-attempt recovery on reschedule.
const AWAITING_COLLECTION_STATUS_ID = 3;
const COMPLETED_AT_FACILITY_STATUS_ID = 12;
const DELIVERY_FAILED_STATUS_ID = 15;

/**
 * Helper: find shops in zone available for a given time slot
 * Used to re-trigger the booking event after reschedule (status 1 only)
 */
async function findAvailableShopsAndNotify(bookingId, updatedBooking) {
    const {
        zoneId,
        collectionDate,
        collectionTimeFrom,
        collectionTimeTo,
        deliveryDate,
        deliveryTimeFrom,
        deliveryTimeTo
    } = updatedBooking;

    const countryCtx = await getCountryContextFromZoneId(zoneId);

    // The booking's distinct selected service IDs. Only shops that actively offer
    // ALL of them are eligible to receive the rescheduled booking.
    const selectedServiceRows = await customerSelectedService.findAll({
        where: { bookingId },
        attributes: ['serviceId'],
    });
    const requiredServiceIds = [
        ...new Set(
            selectedServiceRows
                .map((s) => Number(s.serviceId))
                .filter((id) => Number.isFinite(id) && id > 0)
        ),
    ];

    // Fetch all laundry shops in the zone
    const shopsInZone = await addressDb.findAll({
        where: {
            zoneId: zoneId,
            addressType: 'LaundaryShopAddress'
        },
        include: [
            {
                model: users,
                attributes: ['id', 'firstName', 'lastName', 'email', 'phoneNum'],
                required: false,
                include: [
                    {
                        model: agentSelectServices,
                        as: 'agentServices',
                        where: requiredServiceIds.length > 0
                            ? { serviceId: { [Op.in]: requiredServiceIds }, status: true }
                            : undefined,
                        attributes: ['id', 'serviceId'],
                        required: false
                    },
                    {
                        model: bussinessInformation,
                        as: 'businessInfo',
                        attributes: ['shopName'],
                        required: false
                    }
                ]
            }
        ],
        attributes: ['id', 'status', 'zoneId', 'userId']
    });

    // Check which shops have no conflicting bookings on the new time slot
    const availableShops = [];
    for (const shop of shopsInZone) {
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

        const conflictingBookings = await booking.findAll({
            where: {
                laundryShopId: shop.id,
                id: { [Op.ne]: bookingId },
                [Op.or]: [
                    {
                        [Op.and]: [
                            { collectionDate: collectionDate },
                            { collectionTimeFrom: { [Op.lt]: collectionTimeTo } },
                            { collectionTimeTo: { [Op.gt]: collectionTimeFrom } }
                        ]
                    },
                    {
                        [Op.and]: [
                            { deliveryDate: deliveryDate },
                            { deliveryTimeFrom: { [Op.lt]: deliveryTimeTo } },
                            { deliveryTimeTo: { [Op.gt]: deliveryTimeFrom } }
                        ]
                    }
                ]
            }
        });
        if (!conflictingBookings || conflictingBookings.length === 0) {
            const ownerId = shop.user?.id || shop.userId;
            if (
                await isShopEligibleForBroadcast(
                    ownerId,
                    countryCtx.countryId,
                    {
                        collectionDate,
                        collectionTimeFrom,
                        collectionTimeTo,
                    }
                )
            ) {
                availableShops.push(shop);
            }
        }
    }

    if (availableShops.length === 0) {
        console.log('⚠️ Reschedule: No available/open shops for new time slot — no event sent');
        return { notifiedCount: 0 };
    }

    // Fetch full booking details for the event payload
    const bookingDetails = await booking.findOne({
        where: { id: bookingId },
        include: [
            {
                model: users,
                as: 'customer',
                attributes: ['id', 'firstName', 'lastName', 'email', 'phoneNum', 'userTypeId', 'image']
            },
            {
                model: addressDb,
                as: 'pickupAddress',
                attributes: ['id', 'streetAddress', 'district', 'province', 'postalcode', 'lat', 'lng', 'addressType']
            },
            {
                model: billingDetails,
                as: 'billingDetail',
                attributes: ['total', 'serviceCharge', 'categoryCharge']
            },
            {
                model: zone,
                attributes: ['id', 'zoneMinimumAmount', 'serviceCharge', 'currencyUnitId']
            }
        ]
    });

    const eventData = {
        type: 'bookingRescheduled',
        data: {
            id: bookingDetails.id,
            orderTrackId: bookingDetails.orderTrackId,
            collectionDate: new Date(collectionDate).toISOString(),
            collectionTimeFrom,
            collectionTimeTo,
            deliveryDate: new Date(deliveryDate).toISOString(),
            deliveryTimeFrom,
            deliveryTimeTo,
            driverInstructionOptions: bookingDetails.driverInstructionOptions || null,
            driverInstructionOptions1: bookingDetails.driverInstructionOptions1 || null,
            driverInstruction: bookingDetails.driverInstruction || null,
            paymentConfirmed: bookingDetails.paymentConfirmed || false,
            partialPayment: bookingDetails.partialPayment || false,
            totalItems: bookingDetails.totalItems || 0,
            orderAmount: bookingDetails?.billingDetail?.total || 0,
            frequency: bookingDetails.frequency || 'Just Once',
            pickupAddresId: bookingDetails.pickupAddresId || null,
            dropOffAddressId: bookingDetails.dropOffAddressId || null,
            laundryShopId: availableShops[0]?.id || null,
            customerId: bookingDetails.customer.id,
            pickupAddress: bookingDetails.pickupAddress || {},
            customer: {
                id: bookingDetails.customer.id,
                firstName: bookingDetails.customer.firstName,
                lastName: bookingDetails.customer.lastName,
                email: bookingDetails.customer.email,
                userTypeId: bookingDetails.customer.userTypeId || 2,
                image: bookingDetails.customer.image || null,
                phoneNum: bookingDetails.customer.phoneNum
            },
            zone: bookingDetails.zone || {},
            isRescheduled: true,
            rescheduledCount: bookingDetails.rescheduledCount
        }
    };

    let notifiedCount = 0;
    availableShops.forEach((shop) => {
        if (shop.user && shop.user.id) {
            sendEvent(shop.user.id, eventData);
            notifiedCount += 1;
            console.log(`📡 Reschedule event sent to shop owner: ${shop.user.id}`);
        } else {
            console.warn(`⚠️ Skipping shop ${shop.id} - no associated user found`);
        }
    });
    return { notifiedCount };
}

/**
 * Customer Reschedule Booking Service
 * Handles reschedule with policy enforcement and re-notification when not yet accepted
 */
class RescheduleBookingService {
    async _notifyAssignedAgentOnReschedule(bookingData, { afterFailedLeg = null, deliveryOnly = false, newSlot = null } = {}) {
        try {
            const assignedShopAddressId = bookingData?.adminAssignedShopId || bookingData?.laundryShopId;
            let shopOwnerId = null;
            if (assignedShopAddressId) {
                const shopAddress = await addressDb.findOne({
                    where: { id: assignedShopAddressId },
                    attributes: ['id', 'userId'],
                });
                if (shopAddress?.userId) shopOwnerId = Number(shopAddress.userId);
            }
            const leg = afterFailedLeg === 'delivery' || deliveryOnly ? 'delivery' : 'pickup';
            const assignedId = leg === 'delivery'
                ? bookingData?.deliveryDriverId
                : bookingData?.driverId;
            const driverId = assignedId ? Number(assignedId) : null;

            const orderRef = bookingData.orderTrackId || bookingData.id;
            const slotText = newSlot ? ` New time: ${newSlot}.` : '';
            const title = afterFailedLeg
                ? `New ${leg} time — assign a driver`
                : deliveryOnly ? 'New delivery time' : 'Booking rescheduled by customer';
            const body = afterFailedLeg
                ? `The customer picked a new ${leg} time for order #${orderRef} after the failed ${leg}.${slotText} Assign a driver who is free then.`
                : deliveryOnly
                    ? `The customer changed the delivery time of order #${orderRef}.${slotText}`
                    : `Order #${orderRef} has been rescheduled by the customer.`;

            // The assigned driver (shop owner when the failed job came back), and after
            // a failed attempt or a new delivery time the owner too, since they plan the delivery.
            const targets = new Set();
            if (driverId) targets.add(driverId);
            else if (shopOwnerId) targets.add(shopOwnerId);
            if ((afterFailedLeg || deliveryOnly) && shopOwnerId) targets.add(shopOwnerId);

            for (const targetUserId of targets) {
                sendNotification(targetUserId, title, body, {
                    bookingId: bookingData.id,
                    orderTrackId: bookingData.orderTrackId,
                    eventType: 'booking_rescheduled_by_customer',
                    ...(afterFailedLeg ? { afterFailedLeg: leg } : {}),
                });
            }
        } catch (err) {
            console.error('[reschedule] Failed to send agent notification:', err?.message || err);
        }
    }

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
     * The customer app sends the order's own services back with a new time, without item counts,
     * prices or (in some versions) preferences. Rebuilding the order from that list loses them,
     * so when every service sent is already on the order only the time changes.
     */
    async _sendsOwnServicesBack(bookingId, services) {
        const current = await customerSelectedService.findAll({
            where: { bookingId, status: true },
            attributes: ['serviceId', 'categoryId', 'subCategoryId'],
            raw: true,
        });
        const same = (sent, own) => !sent || Number(sent) === Number(own);
        return services.every((s) =>
            current.some((c) =>
                Number(s.serviceId) === Number(c.serviceId) &&
                same(s.categoryId, c.categoryId) &&
                same(s.subCategoryId, c.subCategoryId)
            )
        );
    }

    /**
     * Reschedule a booking
     * @param {number} bookingId
     * @param {number} customerId
     * @param {Object} newSchedule - { collectionDate, collectionTimeFrom, collectionTimeTo, deliveryDate, deliveryTimeFrom, deliveryTimeTo }
     * @param {string} reasonText
     * @param {Array}  services        - Optional. New services array [{ serviceId, categoryId, subCategoryId, categoryCharge }]
     * @param {Array}  preferencesArray - Optional. New preferences [{ preferenceTypeId, preferenceValueId, serviceId? }]
     * @returns {Object} Reschedule result with fee info
     */
    async rescheduleCustomerBooking(bookingId, customerId, newSchedule, reasonText, services, preferencesArray) {
        const {
            collectionDate,
            collectionTimeFrom,
            collectionTimeTo,
            deliveryDate,
            deliveryTimeFrom,
            deliveryTimeTo,
            rescheduleType,
            // The fee the customer was shown and agreed to (newer apps and the website send it).
            expectedFee,
        } = newSchedule;
        let isDeliveryOnlyReschedule = rescheduleType === 'delivery';

        const scheduleTotalBags =
            newSchedule.totalBags != null && newSchedule.totalBags !== ""
                ? Number(newSchedule.totalBags)
                : null;
        const scheduleSameBagForAllServices =
            newSchedule.sameBagForAllServices != null
                ? newSchedule.sameBagForAllServices !== false
                : null;
        const scheduleTotalItems =
            newSchedule.totalItems != null && newSchedule.totalItems !== ""
                ? Number(newSchedule.totalItems)
                : null;

        // Normalize time strings to HH:mm:ss, store as-is
        const normalizedDeliveryTimeFrom   = this._getTimePart(deliveryTimeFrom,   'deliveryTimeFrom');
        const normalizedDeliveryTimeTo     = this._getTimePart(deliveryTimeTo,     'deliveryTimeTo');
        const normalizedDeliveryDate       = this._getDatePart(deliveryDate,       'deliveryDate');

        // Step 1: Fetch booking and verify ownership
        const bookingData = await booking.findOne({
            where: {
                id: bookingId,
                customerId: customerId
            },
            attributes: [
                'id', 'customerId', 'bookingStatusId', 'zoneId', 'operationalTimeZone',
                'collectionDate', 'collectionTimeFrom', 'collectionTimeTo',
                'deliveryDate', 'deliveryTimeFrom', 'deliveryTimeTo',
                'orderAmount', 'paymentConfirmed', 'rescheduledCount', 'policySnapshot',
                'laundryShopId', 'orderTrackId', 'frequency',
                'driverInstructionOptions', 'driverInstructionOptions1',
                'driverInstruction', 'totalItems',                 'pickupAddresId', 'dropOffAddressId',
                'paymentMethodId', 'paymentType', 'driverId', 'deliveryDriverId', 'adminAssignedShopId',
                'pickupAttemptCount', 'pickupRescheduleRequired', 'pickupDriverLate', 'deliveryAttemptCount',
                'invoiceStatus', 'rescheduleCharge', 'noShowPolicyId', 'subTotal'
            ]
        });

        if (!bookingData) {
            throw new NotFoundError("Booking not found or you don't have permission to reschedule this booking");
        }

        // After pickup the laundry is already with the shop: only the delivery slot can move.
        // Keep the collection that happened, whatever the app sent (older apps send a collection
        // slot or block on it), and skip the collection checks.
        if (isPostPickupRescheduleStatus(bookingData.bookingStatusId)) {
            isDeliveryOnlyReschedule = true;
        }
        // The driver is out to collect and the customer kept that slot: only the delivery moves.
        if (activeTrip(bookingData.bookingStatusId)?.leg === 'pickup' && !isDeliveryOnlyReschedule) {
            const minute = (time, name) => this._getTimePart(String(time || ''), name).slice(0, 5);
            isDeliveryOnlyReschedule =
                this._getDatePart(collectionDate, 'collectionDate') === this._getDatePart(bookingData.collectionDate, 'collectionDate') &&
                minute(collectionTimeFrom, 'collectionTimeFrom') === minute(bookingData.collectionTimeFrom, 'collectionTimeFrom') &&
                minute(collectionTimeTo, 'collectionTimeTo') === minute(bookingData.collectionTimeTo, 'collectionTimeTo');
        }
        const normalizedCollectionTimeFrom = isDeliveryOnlyReschedule
            ? this._getTimePart(String(bookingData.collectionTimeFrom || collectionTimeFrom || ''), 'collectionTimeFrom')
            : this._getTimePart(collectionTimeFrom, 'collectionTimeFrom');
        const normalizedCollectionTimeTo = isDeliveryOnlyReschedule
            ? this._getTimePart(String(bookingData.collectionTimeTo || collectionTimeTo || ''), 'collectionTimeTo')
            : this._getTimePart(collectionTimeTo, 'collectionTimeTo');
        const normalizedCollectionDate = isDeliveryOnlyReschedule
            ? this._getDatePart(bookingData.collectionDate || collectionDate, 'collectionDate')
            : this._getDatePart(collectionDate, 'collectionDate');

        // Step 2: Status validation — block invalid states
        const statusId = bookingData.bookingStatusId;

        if (statusId === 19) {
            throw new ConflictError("Cannot reschedule a cancelled booking");
        }
        if ([16, 17].includes(statusId)) {
            throw new ValidationError("Cannot reschedule a completed booking");
        }
        // A driver is out on the slot the customer is moving: the trip ends and has to be paid for.
        const endedTrip = tripEndedBy(statusId, { deliveryOnly: isDeliveryOnlyReschedule });

        // Step 3: Validate new dates are in the future.
        // Collection and delivery slots are wall clock in the booking's operational zone,
        // whatever the phone's timezone is, so the check (and the history wall-clock) is there.
        const resolvedTz = await resolveBookingOperationalTimeZone(bookingData);

        const newCollectionMoment = moment.tz(
            `${normalizedCollectionDate} ${normalizedCollectionTimeFrom}`,
            'YYYY-MM-DD HH:mm:ss',
            resolvedTz
        );

        // For delivery-only reschedules (status 15), pickup already happened — skip collection future check
        if (!isDeliveryOnlyReschedule && newCollectionMoment.isBefore(moment.tz(resolvedTz))) {
            throw new ValidationError("New collection date and time must be in the future");
        }

        const newDeliveryMoment = moment.tz(
            `${normalizedDeliveryDate} ${normalizedDeliveryTimeFrom}`,
            'YYYY-MM-DD HH:mm:ss',
            resolvedTz
        );
        if (newDeliveryMoment.isBefore(moment.tz(resolvedTz))) {
            throw new ValidationError("New delivery date and time must be in the future");
        }

        // Once the agent has finalized/drafted an invoice, or once we're past pickup
        // (delivery-only reschedule after a failed delivery attempt), the agent's
        // invoice lines are authoritative. A customer reschedule must NOT wipe them —
        // otherwise destroy()+bulkCreate() below deletes the agent's added services and
        // the invoice vanishes in both apps. In those states this is a schedule-only
        // reschedule; ignore any services payload.
        const invoiceLocked = ["finalized", "draft"].includes(
            String(bookingData.invoiceStatus || "").toLowerCase()
        );
        const servicesUpdated =
            Array.isArray(services) &&
            services.length > 0 &&
            !isDeliveryOnlyReschedule &&
            !endedTrip &&
            !invoiceLocked &&
            !(await this._sendsOwnServicesBack(bookingId, services));

        let rescheduleServiceIds = servicesUpdated
            ? services.map((s) => s.serviceId).filter(Boolean)
            : [];
        if (!rescheduleServiceIds.length) {
            const existingRows = await customerSelectedService.findAll({
                where: { bookingId, status: true },
                attributes: ['serviceId'],
            });
            rescheduleServiceIds = existingRows.map((r) => r.serviceId).filter(Boolean);
        }
        await assertDeliveryMeetsTurnaround(
            service,
            rescheduleServiceIds,
            normalizedCollectionDate,
            normalizedDeliveryDate,
            ValidationError
        );

        // Step 4: Get active reschedule policy for the booking's zone
        // The rules copied when the order was booked win: a later policy edit is for new orders.
        const activePolicy = snapshotPolicy(bookingData, 'reschedule') || await this.getActiveReschedulePolicy(bookingData.zoneId);

        // Step 5: Calculate reschedule fee based on booking phase
        const feeDetails = await this.calculateRescheduleFee(bookingData, activePolicy, customerId, {
            deliveryOnly: isDeliveryOnlyReschedule,
        });
        await this._assertFeeWasShown(feeDetails, endedTrip, expectedFee);

        // Step 5b: End the trip first, only if the order is still where it was: the driver may
        // have arrived, collected or delivered while the customer was choosing.
        let statusAfterTrip = null;
        if (endedTrip) {
            statusAfterTrip = STATUS_AFTER_TRIP[endedTrip.leg];
            const [claimed] = await booking.update(
                { bookingStatusId: statusAfterTrip },
                { where: { id: bookingId, bookingStatusId: statusId } }
            );
            if (!claimed) {
                throw new ConflictError('Your order has just moved on. Open it again to see what you can change now');
            }
        }

        // Step 6: Update services only when this is a safe, pre-invoice reschedule
        // (see servicesUpdated computed above — invoice-locked / delivery-only
        // reschedules keep the agent's finalized invoice lines untouched).
        let newOrderAmount = bookingData.orderAmount; // keep existing amount if no services sent

        if (servicesUpdated) {
            const currentDate = new Date().toISOString().split('T')[0];
            const currentTime = new Date().toLocaleTimeString('en-US', {
                hour: '2-digit', minute: '2-digit', hour12: false
            });

            // Delete all existing selected services for this booking
            await customerSelectedService.destroy({ where: { bookingId } });

            // Build and bulk-insert new service rows (zone catalog resolver)
            const serviceRows = [];
            let categoryCharge = 0;
            for (const s of services) {
                const row = {
                    bookingId,
                    serviceId: s.serviceId,
                    date: currentDate,
                    time: currentTime,
                    // Model default is status:false; without this the recreated lines
                    // are invisible to both apps (all reads filter status:true).
                    status: true
                };
                if (s.categoryId)    row.categoryId    = s.categoryId;
                if (s.subCategoryId) row.subCategoryId = s.subCategoryId;
                if (s.subCategoryId) {
                    await zoneCatalogService.assertLineEnabled(bookingData.zoneId, {
                        serviceId: s.serviceId,
                        categoryId: s.categoryId,
                        subCategoryId: s.subCategoryId,
                    });
                    const resolved = await zoneCatalogService.resolvePrice(
                        bookingData.zoneId,
                        { subCategoryId: s.subCategoryId }
                    );
                    row.categoryPrice = resolved.price;
                }
                if (s.serviceInstruction) row.serviceInstruction = s.serviceInstruction;
                if (s.items != null && s.items !== "") row.items = Number(s.items);
                const bagVal = s.bags ?? s.bagsCount;
                if (bagVal != null && bagVal !== "") {
                    const n = Number(bagVal);
                    if (Number.isFinite(n) && n > 0) row.bags = Math.floor(n);
                }
                const qty = Number(row.items) > 0 ? Number(row.items) : 1;
                categoryCharge += parseFloat(row.categoryPrice || 0) * qty;
                serviceRows.push(row);
            }
            newOrderAmount = categoryCharge;
            await customerSelectedService.bulkCreate(serviceRows);
            console.log(`✅ Reschedule: replaced ${serviceRows.length} service(s) for booking ${bookingId}`);

            // Update billing details total with new category charge
            await billingDetails.update(
                { total: categoryCharge },
                { where: { bookingId } }
            );
        }

        // Step 7: Update preferences if provided (only when services are also updated)
        if (servicesUpdated && preferencesArray && preferencesArray.length > 0) {
            const serviceIds = services.map((s) => s.serviceId);

            // Delete all existing booking preferences
            await bookingPreference.destroy({ where: { bookingId } });

            const prefsToCreate = [];

            for (const pref of preferencesArray) {
                const { preferenceTypeId, preferenceValueId, serviceId, parentPreferenceValueId } = pref;

                if (!preferenceTypeId || !preferenceValueId) {
                    throw new ValidationError(
                        'preferenceTypeId and preferenceValueId are required for each preference'
                    );
                }

                // Validate preference belongs to the service(s) in this booking
                const targetServiceIds = serviceId ? [serviceId] : serviceIds;
                const prefExists = await serviceWithPreferences.findOne({
                    where: {
                        serviceId: { [Op.in]: targetServiceIds },
                        preferenceTypeId,
                        status: true
                    }
                });
                if (!prefExists) {
                    throw new ValidationError(
                        `Preference type ${preferenceTypeId} is not available for the selected service(s)`
                    );
                }
                await zoneCatalogService.assertPreferenceEnabled(bookingData.zoneId, {
                    preferenceTypeId,
                    serviceIds: targetServiceIds,
                    serviceId: serviceId || null,
                });

                // Validate preference value belongs to preference type
                const prefValue = await preferenceValues.findOne({
                    where: { id: preferenceValueId, preferenceTypeId, status: true }
                });
                if (!prefValue) {
                    throw new ValidationError(
                        `Preference value ${preferenceValueId} is invalid or does not belong to preference type ${preferenceTypeId}`
                    );
                }

                prefsToCreate.push({
                    bookingId,
                    preferenceTypeId,
                    preferenceValueId,
                    parentPreferenceValueId: parentPreferenceValueId || null
                });
            }

            if (prefsToCreate.length > 0) {
                await bookingPreference.bulkCreate(prefsToCreate);
                console.log(`✅ Reschedule: replaced ${prefsToCreate.length} preference(s) for booking ${bookingId}`);
            }
        } else if (servicesUpdated) {
            // Services changed but no new preferences sent — clear old preferences
            await bookingPreference.destroy({ where: { bookingId } });
        }

        // Step 7.5: Stripe off-session charge when policy fee > 0 (same pattern as cancellation)
        let stripeChargeResult = null;
        let stripeChargeError = null;
        const chargeAmount = parseFloat(feeDetails.rescheduleCharge);
        if (chargeAmount > 0) {
            const savedPaymentMethodId = bookingData.paymentMethodId;

            if (savedPaymentMethodId) {
                const customerData = await users.findOne({
                    where: { id: customerId },
                    attributes: [
                        'id',
                        'firstName',
                        'lastName',
                        'email',
                        'stripeCustomerId',
                    ],
                });

                if (customerData?.stripeCustomerId) {
                    try {
                        const idempotencyKey = `reschedule-booking-${bookingId}-customer-${customerId}-n${bookingData.rescheduledCount + 1}`;
                        const stripePresentation = buildStripeChargePresentation({
                            chargeType: "reschedule_fee",
                            bookingId,
                            orderTrackId: bookingData.orderTrackId,
                            amount: chargeAmount,
                            // calculateRescheduleFee always sets it (policy's, else the zone's).
                            currency: feeDetails.currency,
                            paymentType: bookingData.paymentType || "card",
                            customer: customerData,
                            agent: {},
                            zoneId: bookingData.zoneId,
                            laundryShopId: bookingData.laundryShopId,
                            extra: {
                                rescheduledCount: bookingData.rescheduledCount + 1,
                            },
                        });
                        stripeChargeResult = await chargeOffSession(
                            chargeAmount,
                            customerData.stripeCustomerId,
                            savedPaymentMethodId,
                            idempotencyKey,
                            stripePresentation
                        );
                        console.log(
                            `✅ Reschedule charge of ${chargeAmount} ${feeDetails.currency} charged for booking ${bookingId}`
                        );
                    } catch (chargeErr) {
                        stripeChargeError = chargeErr.message || String(chargeErr);
                        console.error(
                            `❌ Failed to charge reschedule fee for booking ${bookingId}:`,
                            stripeChargeError
                        );
                    }
                } else {
                    stripeChargeError = 'No Stripe customer ID found for this customer';
                    console.warn(
                        `⚠️ Cannot charge reschedule fee — no stripeCustomerId for customer ${customerId}`
                    );
                }
            } else {
                stripeChargeError = 'No saved payment method found for this booking';
                console.warn(
                    `⚠️ Cannot charge reschedule fee — no paymentMethodId on booking ${bookingId}`
                );
            }
        }

        // Resolve booking status after reschedule when recovering from a failed attempt:
        //  - Delivery Failed (15): items are washed & ready at facility → move to
        //    Completed (At Facility, 12) so the agent can re-dispatch delivery on the new slot.
        //  - Pickup Failed: stay Awaiting Collection and clear only the unresolved
        //    reschedule flag. Keep pickupAttemptCount cumulative for policy limits.
        const isPickupFailed =
            statusId === AWAITING_COLLECTION_STATUS_ID &&
            Boolean(bookingData.pickupRescheduleRequired);
        let resolvedBookingStatusId = statusId;
        const statusResetFields = {};
        if (statusId === DELIVERY_FAILED_STATUS_ID) {
            resolvedBookingStatusId = COMPLETED_AT_FACILITY_STATUS_ID;
            statusResetFields.bookingStatusId = COMPLETED_AT_FACILITY_STATUS_ID;
        } else if (isPickupFailed) {
            resolvedBookingStatusId = AWAITING_COLLECTION_STATUS_ID;
            statusResetFields.pickupRescheduleRequired = false;
            // Consume the late-driver waiver: this reschedule was free; a later
            // voluntary reschedule should be charged normally.
            statusResetFields.pickupDriverLate = false;
        } else if (endedTrip) {
            resolvedBookingStatusId = statusAfterTrip;
            if (endedTrip.leg === 'pickup') {
                statusResetFields.pickupRescheduleRequired = false;
                statusResetFields.pickupDriverLate = false;
            }
        }

        // Step 8: Update booking with new dates, new order amount and reschedule metadata
        await booking.update(
            {
                collectionDate: normalizedCollectionDate,
                collectionTimeFrom: normalizedCollectionTimeFrom,
                collectionTimeTo: normalizedCollectionTimeTo,
                deliveryDate: normalizedDeliveryDate,
                deliveryTimeFrom: normalizedDeliveryTimeFrom,
                deliveryTimeTo: normalizedDeliveryTimeTo,
                orderAmount: newOrderAmount,
                rescheduledCount: bookingData.rescheduledCount + 1,
                rescheduleReason: reasonText || null,
                // Running total of reschedule fees on this order (reports and shop net read it
                // as the order's total); each reschedule's own fee is in booking_reschedules.
                rescheduleCharge:
                    Math.round(((parseFloat(bookingData.rescheduleCharge) || 0) +
                        (parseFloat(feeDetails.rescheduleCharge) || 0)) * 100) / 100,
                ...(scheduleTotalBags != null ? { totalBags: scheduleTotalBags } : {}),
                ...(scheduleSameBagForAllServices != null ? { sameBagForAllServices: scheduleSameBagForAllServices } : {}),
                ...(scheduleTotalItems != null ? { totalItems: scheduleTotalItems } : {}),
                ...statusResetFields,
            },
            { where: { id: bookingId } }
        );

        // Step 8b: One log row per reschedule. `phase` says whether it ended a driver's trip
        // (cancelling later takes that fee into account).
        const rescheduleRow = await bookingReschedule.create({
            bookingId,
            customerId,
            phase: reschedulePhaseName(statusId, endedTrip),
            charge: feeDetails.rescheduleCharge || 0,
            driverLate: feeDetails.driverLate === true,
        });
        // Not charged now (cash order, no card, declined card): the customer owes it to this
        // order's shop and it is added to their next bill (services/outstandingFeeService.js).
        if (chargeAmount > 0 && !stripeChargeResult) {
            await require('../outstandingFeeService').recordUnpaidFee({
                feeType: 'reschedule',
                sourceRefId: rescheduleRow.id,
                bookingId,
                amount: chargeAmount,
                currency: feeDetails.currency,
                actorType: 'customer',
                actorId: customerId,
            });
        }
        // Charged to the card now: the platform holds it; the order's shop gets its share.
        if (chargeAmount > 0 && stripeChargeResult) {
            await require('../outstandingFeeService').recordChargedFee({
                feeType: 'reschedule',
                sourceRefId: rescheduleRow.id,
                bookingId,
                amount: chargeAmount,
                currency: feeDetails.currency,
                paymentIntentId: stripeChargeResult?.id || null,
                actorType: 'customer',
                actorId: customerId,
            });
        }

        // Step 9: Add booking history entry on the booking's operational wall clock
        const rescheduleMoment = moment.tz(resolvedTz);
        await bookingHistory.create({
            bookingId,
            bookingStatusId: resolvedBookingStatusId,
            date: rescheduleMoment.format('YYYY-MM-DD'),
            time: rescheduleMoment.format('HH:mm:ss')
        });

        const slotText = (day, from, to) =>
            [day, from && `${String(from).slice(0, 5)}–${String(to || '').slice(0, 5)}`].filter(Boolean).join(' ');
        if (endedTrip) {
            await this._endTrip(bookingData, endedTrip, {
                customerId,
                newSlot: endedTrip.leg === 'pickup'
                    ? slotText(normalizedCollectionDate, normalizedCollectionTimeFrom, normalizedCollectionTimeTo)
                    : slotText(normalizedDeliveryDate, normalizedDeliveryTimeFrom, normalizedDeliveryTimeTo),
                fee: chargeAmount,
                currency: feeDetails.currency,
                charged: stripeChargeResult !== null,
                driverLate: feeDetails.driverLate === true,
            });
        }
        // Notify assigned agent/shop owner that customer changed schedule.
        else await this._notifyAssignedAgentOnReschedule(bookingData, {
            afterFailedLeg: statusId === DELIVERY_FAILED_STATUS_ID ? 'delivery' : isPickupFailed ? 'pickup' : null,
            deliveryOnly: isDeliveryOnlyReschedule,
            newSlot: isDeliveryOnlyReschedule
                ? slotText(normalizedDeliveryDate, normalizedDeliveryTimeFrom, normalizedDeliveryTimeTo)
                : isPickupFailed
                    ? slotText(normalizedCollectionDate, normalizedCollectionTimeFrom, normalizedCollectionTimeTo)
                    : null,
        });

        // Step 10: If status is 1 (created, no agent accepted yet) re-fire the booking event
        // so agents are notified of the updated schedule and services
        if (statusId === 1) {
            const countryCtx = await getCountryContextFromZoneId(bookingData.zoneId);
            const platformOpenNow = await isPlatformOpenNow(countryCtx.countryId);
            const zoneOpenNow = await isAnyShopOpenInZone(bookingData.zoneId);

            if (!platformOpenNow) {
                const afterHoursExpiry = await getAfterHoursOrderExpireTime(
                    countryCtx.countryId,
                    new Date()
                );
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
                    `[reschedule] booking ${bookingId} held (after-hours) — expires ${afterHoursExpiry.platformOpenDay} ${afterHoursExpiry.orderExpireTime}`
                );
                const { releaseHeldBookingsForZone } = require('../bookingHeldReleaseService');
                await releaseHeldBookingsForZone(bookingData.zoneId);
            } else if (zoneOpenNow) {
                console.log(
                    '🔄 Booking status is 1 — re-triggering agent notification with new schedule'
                );
                const visibleAt = new Date();
                const expireTime = getOrderExpireTime(resolvedTz);
                await booking.update(
                    {
                        agentBroadcastHeld: false,
                        agentVisibleAt: visibleAt,
                        orderExpireTime: expireTime,
                        placedOutsidePlatformHours: false,
                    },
                    { where: { id: bookingId } }
                );

                const notifyResult = await findAvailableShopsAndNotify(bookingId, {
                    zoneId: bookingData.zoneId,
                    collectionDate: normalizedCollectionDate,
                    collectionTimeFrom: normalizedCollectionTimeFrom,
                    collectionTimeTo: normalizedCollectionTimeTo,
                    deliveryDate: normalizedDeliveryDate,
                    deliveryTimeFrom: normalizedDeliveryTimeFrom,
                    deliveryTimeTo: normalizedDeliveryTimeTo,
                });
                const notifiedCount = notifyResult?.notifiedCount ?? 0;

                if (notifiedCount === 0) {
                    await booking.update(
                        {
                            agentBroadcastHeld: true,
                            agentVisibleAt: null,
                            orderExpireTime: null,
                            placedOutsidePlatformHours: false,
                        },
                        { where: { id: bookingId } }
                    );
                    console.log(
                        `[reschedule] booking ${bookingId} held — no agent notified`
                    );
                }
            } else {
                await booking.update(
                    {
                        agentBroadcastHeld: true,
                        agentVisibleAt: null,
                        orderExpireTime: null,
                        placedOutsidePlatformHours: false,
                    },
                    { where: { id: bookingId } }
                );
                console.log(
                    `[reschedule] booking ${bookingId} held — no shop open in zone`
                );
            }
        }

        return {
            bookingId,
            orderTrackId: bookingData.orderTrackId,
            status: 'rescheduled',
            rescheduledCount: bookingData.rescheduledCount + 1,
            servicesUpdated,
            newSchedule: {
                collectionDate: normalizedCollectionDate,
                collectionTimeFrom: normalizedCollectionTimeFrom,
                collectionTimeTo: normalizedCollectionTimeTo,
                deliveryDate: normalizedDeliveryDate,
                deliveryTimeFrom: normalizedDeliveryTimeFrom,
                deliveryTimeTo: normalizedDeliveryTimeTo
            },
            newOrderAmount,
            rescheduleCharge: feeDetails.rescheduleCharge,
            currency: feeDetails.currency,
            policyApplied: feeDetails.policyApplied,
            message: feeDetails.message,
            rescheduleFeeCharged: stripeChargeResult !== null,
            stripeChargeId: stripeChargeResult?.id || null,
            stripeChargeStatus: stripeChargeResult?.status || null,
            stripeChargeError
        };
    }

    /**
     * Get active reschedule policy for a zone, then global (`zoneId: null`).
     * Same fallback as admin/customer getActivePolicies — do not treat a missing
     * zone row as a free reschedule when a platform default exists.
     * @param {number} zoneId
     */
    async getActiveReschedulePolicy(zoneId) {
        return activePoliciesService.getActiveReschedulePolicy(zoneId);
    }

    /**
     * What moving the slot costs now.
     *  - No driver is out for it: free, always (also after a missed collection or delivery).
     *  - The driver is on the way: the policy's fee (rescheduleConfig atDelivery*: "once the driver
     *    has set off"), every time.
     *  - The driver is at the door in the booked slot: the no-show fee when that is higher, so
     *    moving the slot is never a cheaper way out of a missed visit.
     *  - The driver is late for the slot: free.
     */
    async calculateRescheduleFee(bookingData, activePolicy, customerId, { deliveryOnly = false } = {}) {
        const config = activePolicy?.rescheduleConfig;
        // Fees are in the policy's currency when it names one, else the booking zone's.
        const currency = config?.atDeliveryAbsoluteCurrency || await zoneCurrencyCode(bookingData.zoneId);
        const free = (policyApplied, message, extra = {}) =>
            ({ rescheduleCharge: 0, currency, policyApplied, message, ...extra });

        const trip = tripEndedBy(bookingData.bookingStatusId, { deliveryOnly });
        if (!trip) return free('Free Reschedule', 'Changing the time is free');

        const lateness = await driverLateness(bookingData, trip.leg);
        if (lateness.late) {
            return free('Free Reschedule — Driver Late', 'No charge, because our driver is late', { trip, driverLate: true });
        }

        const round = (n) => Math.round((Number(n) || 0) * 100) / 100;
        let charge = 0;
        let policyApplied = 'Driver On The Way';
        if (config && config.isActive !== false) {
            const orderAmount = parseFloat(bookingData.orderAmount) || 0;
            charge = Math.max(
                parseFloat(config.atDeliveryAbsoluteAmount) || 0,
                (orderAmount * (parseFloat(config.atDeliveryPercentage) || 0)) / 100
            );
        }
        let message = 'Our driver is already on the way, so changing the time has a fee';
        let feeCurrency = currency;
        if (trip.atDoor && !lateness.beforeWindow) {
            const noShow = require('../Agent/noShowEnforcementService');
            const visit = noShow._calculateBaseFee(
                lateness.policyRecord?.noShowConfig,
                trip.leg,
                noShow._resolveOrderValue(bookingData),
                currency
            );
            if (visit.fee > charge) {
                charge = visit.fee;
                feeCurrency = visit.currency || currency;
            }
            policyApplied = 'Driver At The Door';
            message = 'Our driver is at your door, so changing the time has a fee';
        }
        charge = round(charge);
        if (!(charge > 0)) return free('Free Reschedule', 'Changing the time is free', { trip });
        return { rescheduleCharge: charge, currency: feeCurrency, policyApplied, message, trip };
    }

    /** A fee is only taken when the customer saw it: it may have started while they were choosing. */
    async _assertFeeWasShown(feeDetails, endedTrip, expectedFee) {
        const fee = Number(feeDetails.rescheduleCharge) || 0;
        if (!endedTrip) return;
        const shown = expectedFee === undefined || expectedFee === null || expectedFee === '' ? null : Number(expectedFee);
        if (shown !== null && Number.isFinite(shown) && shown + 0.001 >= fee) return;
        if (shown === null && fee === 0) return;
        const { warmCurrencySymbols, currencySymbolOf } = require('../../utils/currencySymbols');
        await warmCurrencySymbols();
        const money = `${currencySymbolOf(feeDetails.currency) || ''}${fee.toFixed(2)}`;
        const where = endedTrip.atDoor ? 'at your door' : 'on the way';
        throw new ConflictError(
            shown === null
                ? `Our driver is ${where}. Changing the time now costs ${money}. Please update the app to change it.`
                : `Our driver is now ${where}, so changing the time costs ${money}. Please check the new fee and confirm again.`,
            { code: RESCHEDULE_ON_THE_ROAD_CODE, rescheduleCharge: fee, currency: feeDetails.currency }
        );
    }

    /**
     * The customer moved the slot a driver was out for: the visit is closed, the job goes back to
     * the shop, the map stops, and everybody hears it. The time is already saved: never throws.
     */
    async _endTrip(bookingData, trip, { customerId, newSlot, fee, currency, charged, driverLate }) {
        const bookingId = bookingData.id;
        const safely = async (what, fn) => {
            try { return await fn(); } catch (err) {
                console.error(`[reschedule] ${what} for booking ${bookingId} failed:`, err?.message || err);
                return null;
            }
        };
        await safely('closing the visit', () => bookingAttempt.update(
            { status: 'superseded' },
            { where: { bookingId, attemptType: trip.leg, status: 'arrived' } }
        ));
        const released = await safely('handing the job back', () =>
            require('../Agent/driverManagementService').releaseLegAfterFailedAttempt({
                bookingId,
                attemptType: trip.leg,
                failedByUserId: customerId,
                movedByCustomer: true,
            })
        );
        await safely('stopping the map', () =>
            require('../../utils/liveTrackingRtdb').closeLiveTrackingSession(bookingId, { reason: 'customer_rescheduled', clearPosition: true })
        );
        await safely('notifications', async () => {
            const shopAddressId = bookingData.laundryShopId || bookingData.adminAssignedShopId;
            const shop = shopAddressId
                ? await addressDb.findOne({ where: { id: shopAddressId }, attributes: ['userId'] })
                : null;
            const { warmCurrencySymbols, currencySymbolOf } = require('../../utils/currencySymbols');
            await warmCurrencySymbols();
            await notifyTripEndedByCustomer({
                bookingId,
                orderTrackId: bookingData.orderTrackId,
                leg: trip.leg,
                atDoor: trip.atDoor,
                driverId: released?.fromUserId || (trip.leg === 'pickup' ? bookingData.driverId : bookingData.deliveryDriverId),
                ownerId: released?.ownerId || shop?.userId || null,
                customerId,
                newSlot,
                feeText: fee > 0 ? `${currencySymbolOf(currency) || ''}${Number(fee).toFixed(2)}` : '',
                charged,
                driverLate,
            }, { sendEvent, sendNotification });
        });
    }

    /**
     * Get reschedule history for a customer
     * @param {number} customerId
     * @param {number} days
     */
    async getCustomerRescheduleHistory(customerId, days = 30) {
        const windowStart = moment().subtract(days, 'days').toDate();

        const reschedules = await booking.findAll({
            where: {
                customerId,
                rescheduledCount: { [Op.gt]: 0 },
                updatedAt: { [Op.gte]: windowStart }
            },
            attributes: [
                'id', 'orderTrackId', 'collectionDate', 'collectionTimeFrom', 'collectionTimeTo',
                'deliveryDate', 'deliveryTimeFrom', 'deliveryTimeTo',
                'rescheduledCount', 'rescheduleReason', 'rescheduleCharge',
                'bookingStatusId', 'orderAmount', 'updatedAt'
            ],
            order: [['updatedAt', 'DESC']]
        });

        return {
            totalRescheduled: reschedules.length,
            windowDays: days,
            reschedules
        };
    }
}

module.exports = new RescheduleBookingService();
