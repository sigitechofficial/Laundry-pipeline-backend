require("dotenv").config();
const outstandingFeeService = require('../../services/outstandingFeeService');
const {
    users,
    userType,
    booking,
    otpVerification,
    deviceToken,
    bookingHistory,
    billingDetails,
    categories,
    subCategories,
    addressDb,
    customerSelectedService,
    bookingStatus,
    service,
    zone,
    OnHoldConfirmation,
    proofOfDeliveries,
    bussinessInformation,
    onHoldOption,
    onHoldCustomerOption,
    serviceCategories,
    servicePreferences,
    countries,
    agentSelectServices,
    cities,
} = require("../../models");
const sequelize = require("sequelize");
const { redact } = require("../../utils/redact");
const { Op } = require("sequelize");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
var JSbarcode = require("jsbarcode");
const redisCli = require("../../redis/redis");
const otpGenerator = require("otp-generator");
const customError = require("../../middlewares/customError");
const otpMail = require("../../helper/otpMail");
const error = require("../../middlewares/error");
const path = require("path");
const { stat, rmSync } = require("fs");
const stripe = require("../stripe");
const { request } = require("http");
const checkServiceAvailability = require("../../utils/haversineFormula");
const { literal, fn, col } = require("sequelize");
const getdistance = require("../../utils/distanceCalculator");
const { sendEvent } = require("../../socket_io");
const { title } = require("process");
const { confirmIntend, paymentIntentGet, getIntent, attachPaymentMethodToCustomer } = require("../stripe");
const { sendNotification } = require("../../utils/notification");
const customerOrderService = require('../../services/Customer/customerOrderService');
const cancelBookingService = require('../../services/Customer/cancelBookingService');
const ResponseHelper = require('../../utils/responseHelper');
const { ValidationError } = require('../../middlewares/universalErrorHandler');
const {
    serviceManagementService,
    activePoliciesService,
    bannerService
} = require('../../services/Admin');
const zoneCatalogService = require('../../services/Admin/zoneCatalogService');
const { sendEmailViaAPI } = require('../../helper/zeptomailApi');

const customerPostcodeService = require('../../services/Customer/customerPostcodeService');
const { getPostcodeActorId } = require('../../utils/postcodeActor');
const rescheduleBookingService = require('../../services/Customer/rescheduleBookingService');
const accountDeletionReasonService = require('../../services/Admin/accountDeletionReasonService');

//!------------------------Boooking Management-------------------------------//
/*
 *   Customer Create Booking
 */

async function createBooking(req, res) {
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
        stripeCustomerId,
        tipAmount,
        couponCode,
        clientTimeZone,
        paymentType,
        repairItems,
        collectionImageUrls,
    } = req.body;

    const userId = req.user.id;

    // Call service to handle business logic
    const result = await customerOrderService.createBooking({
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
        stripeCustomerId,
        tipAmount,
        couponCode,
        clientTimeZone,
        paymentType,
        repairItems,
        collectionImageUrls,
    }, userId, {
        // Optional: a retry with the same key returns the order already placed.
        idempotencyKey: req.get('Idempotency-Key') || req.get('X-Idempotency-Key') || null,
    });

    // The new order, so the app can offer "Add to calendar" right away.
    return ResponseHelper.success(res, result.message, {
        bookingId: result.bookingId ?? null,
        orderTrackId: result.orderTrackId ?? null,
        // Card orders: { total, creditUsed, onCard, currency, currencySymbol } of the booking payment.
        bookingPayment: result.bookingPayment ?? null,
    });
}

/*
 * Payment Intent Confirm
 */
async function updateBookingUpfrontAmount(req, res) {
    const { bookingId, IntentId } = req.query;

    // Call service to handle business logic
    const result = await customerOrderService.updateBookingUpfrontAmount({
        bookingId,
        IntentId
    });

    // Return response using ResponseHelper success method
    return ResponseHelper.success(res, result.message, {});
}

/*
 * Show Customer On Hold Reason
 */
async function onHoldCustomerShow(req, res) {
    const bookingId = req.body?.bookingId ?? req.query?.bookingId;

    // Call service to handle business logic
    const result = await customerOrderService.onHoldCustomerShow({
        bookingId
    });

    // Return response using ResponseHelper success method
    return ResponseHelper.success(res, result.message, result.data);
}

/*
 *   on Hold Laundry Customer response Updated
 */
async function customerResponseUpdate(req, res) {
    const { bookingId, customerResponse } = req.body;

    // Call service to handle business logic
    const result = await customerOrderService.customerResponseUpdate({
        bookingId,
        customerResponse,
        customerId: req.user.id
    });

    // Return response using ResponseHelper success method
    return ResponseHelper.success(res, result.message, {});
}

/*
 * Customer All bookings
 */
async function allBookings(req, res) {
    const userId = req.user.id;

    // Call service to handle business logic
    const result = await customerOrderService.allBookings({
        userId
    });

    // Return response using ResponseHelper success method
    return ResponseHelper.success(res, result.message, result.data);
}

/*
 * Customer booking Detail
 */
async function bookingDetailsById(req, res) {
    const { bookingId, orderTrackId } = req.query;

    // Call service to handle business logic
    const result = await customerOrderService.bookingDetailsById({
        bookingId,
        orderTrackId,
    });

    // Return response using ResponseHelper success method
    return ResponseHelper.success(res, result.message, result.data);
}

/*
 * Customer detailed track-order timeline
 */
async function trackOrder(req, res) {
    const { bookingId, orderTrackId, timeZone } = req.query;

    if (!bookingId && !orderTrackId) {
        throw new ValidationError("bookingId or orderTrackId is required");
    }

    const result = await customerOrderService.trackOrder({
        bookingId,
        orderTrackId,
        timeZone,
    });

    return ResponseHelper.success(res, result.message, result.data);
}

/*
 * Services For the Customer
 */
async function allServices(req, res) {
    const result = await customerOrderService.allServices(req.query || {});

    return ResponseHelper.success(res, result.message, result.data);
}

/*
 *  Specific Service Detail For the Customer
 */
async function serviceDetail(req, res) {
    // Call service to handle business logic
    const { lat, lng, zoneId } = req.query;
    const result = await customerOrderService.serviceDetail({ lat, lng, zoneId });

    // Return response using ResponseHelper success method
    return ResponseHelper.success(res, result.message, result.data);
}

/*
 *  Add-on services for the customer's price estimate (registered or guest)
 */
async function addOnServicesForEstimate(req, res) {
    const { lat, lng, zoneId } = req.query;
    const result = await customerOrderService.addOnServicesForEstimate({ lat, lng, zoneId });
    return ResponseHelper.success(res, result.message, result.data);
}

/*
 *  Customer Addresses
 */
async function customerAddresses(req, res) {
    const userId = req.user.id;

    // Call service to handle business logic
    const result = await customerOrderService.customerAddresses({
        userId
    });

    // Return response using ResponseHelper success method
    return ResponseHelper.success(res, result.message, result.data);
}

/*
 *  fetch Specific Zone and Charges
 */
/*
 *  GET /customer/outstandingFees — the customer's unpaid fees, why, and whether cash is blocked.
 */
async function outstandingFees(req, res) {
    const data = await outstandingFeeService.getCustomerSummary(req.user.id, {
        currency: req.query?.currency,
    });
    return ResponseHelper.success(res, 'Unpaid fees', data);
}

async function fetchZoneAndCharges(req, res) {
    const { lat, lng, subCategoryIds, addOnServiceIds, repairOptionIds } = req.query;
    const result = await customerOrderService.fetchZoneAndCharges({
        lat,
        lng,
        subCategoryIds,
        addOnServiceIds,
        repairOptionIds,
    });

    // Signed-in customer: their unpaid fees from earlier orders (checkout shows them and
    // disables cash when blocked). New optional key; old apps ignore it.
    if (req.user?.id && !req.user?.guest && result?.data) {
        try {
            result.data.outstandingFees = await outstandingFeeService.getCustomerSummary(req.user.id, {
                currency: result.data.currency?.name,
            });
        } catch (err) {
            console.warn('[fetchZoneAndCharges] unpaid fees not added:', err.message);
        }
    }
    // Storage fee rules after a missed delivery in this zone (checkout / policies). Optional key.
    if (result?.data?.zoneId) {
        try {
            result.data.storagePolicy = await require('../../services/storageFeeService')
                .policyForDisplay(result.data.zoneId, result.data.currency?.symbol || '');
        } catch (err) {
            console.warn('[fetchZoneAndCharges] storage policy not added:', err.message);
        }
    }

    // Return response using ResponseHelper success method
    return ResponseHelper.success(res, result.message, result.data);
}

/*
 *  Country-scoped booking slots (platform operational hours)
 */
async function getBookingSlots(req, res) {
    const bookingSlotsService = require("../../services/Customer/bookingSlotsService");
    const result = await bookingSlotsService.getBookingSlots({
        countryId: req.query.countryId,
        zoneId: req.query.zoneId,
        clientTimeZone: req.query.clientTimeZone,
        type: req.query.type,
        daysCount: req.query.daysCount,
        startAfterHours: req.query.startAfterHours,
        fromDate: req.query.fromDate,
    });

    return ResponseHelper.success(res, result.message, result.data);
}


/*
 *  Create Intent Using Stripe
 */
async function createIntentUsingStripe(req, res) {
    console.log("=== Create Setup Intent Using Stripe ===");
    console.log("Request Body:", JSON.stringify(redact(req.body), null, 2));
    console.log("User ID:", req.user?.id);
    
    // Stripe customer is resolved server-side from the authenticated user
    // (any client-sent customerId is ignored). The service self-heals users
    // that don't have a Stripe customer yet.
    // NOTE: Setup Intent is created to save payment method without charging;
    // payment is charged later when the booking reaches the laundry shop.
    const result = await customerOrderService.createIntentUsingStripe({
        userId: req.user?.id
    });

    // Return response using ResponseHelper success method
    return ResponseHelper.success(res, result.message, result.data);
}


/*
 *  Get Service Preferences
 */
async function getPrefrencesValues(req, res) {
    const typeEnumValues = servicePreferences.rawAttributes.type.values;
    const chooseTemperatureEnumValues =
        servicePreferences.rawAttributes.chooseTemperature.values;

    console.log("Type Enum Values:", typeEnumValues);
    console.log("Choose Temperature Enum Values:", chooseTemperatureEnumValues);

    return res.json(
        responsefunc(
            "1",
            "Data fetched",
            { type: typeEnumValues, chooseTemperature: chooseTemperatureEnumValues },
            ""
        )
    );
}

/*
 * Get All On-Hold Bookings
 */
async function getOnHoldBookings(req, res) {
    const { bookingId } = req.params;

    // Call service to handle business logic
    const result = await customerOrderService.getOnHoldBookings({
        bookingId,
        customerId: req.user.id,
        includeAnswered: req.query.include === 'all',
    });

    // Return response using ResponseHelper success method
    return ResponseHelper.success(res, result.message, result.data);
}



/*
 * Update Customer response for on hold booking
 */
async function updateCustomerResponseForOnHoldBooking(req, res) {
    const { responses, bookingId } = req.body;

    // Call service to handle business logic
    const result = await customerOrderService.updateCustomerResponseForOnHoldBooking({
        responses,
        bookingId,
        customerId: req.user.id
    });

    // Return response using ResponseHelper success method
    return ResponseHelper.success(res, result.message, result.data);
}


/*
 * Get All Bookings with On-Hold Status for a Customer
 */
async function getOnHoldBookingsForCustomer(req, res) {
    const customerId = req.user.id;

    // Call service to handle business logic
    const result = await customerOrderService.getOnHoldBookingsForCustomer({
        customerId,
        includeResolved: req.query.include === 'resolved',
    });

    // Return response using ResponseHelper success method
    return ResponseHelper.success(res, result.message, result.data);
}


/*
 * Get All Service With Preferences
 */
async function getAllServiceWithPreferenceDetails(req, res) {
    const { serviceId } = req.params;
    const getData = await serviceManagementService.getAllPreferenceTypesAndServiceDetails(serviceId);
    const catalogZoneId = await zoneCatalogService.resolveCatalogZoneId(req.query || {});
    if (catalogZoneId) {
        getData.serviceCategoriesData =
            await zoneCatalogService.applyToServiceCategoriesData(
                getData.serviceCategoriesData,
                catalogZoneId,
                serviceId
            );
        getData.preferencesData =
            await zoneCatalogService.applyToServicePreferencesData(
                getData.preferencesData,
                catalogZoneId,
                serviceId,
                { includeDisabled: false }
            );
    }
    return ResponseHelper.success(res, "All Preferences and Services Data Fetched", getData);
}

/*
 * Repair / alteration catalog: garments + linked add-on options
 */
async function getRepairCatalog(req, res) {
    const { serviceId } = req.params;
    const result = await customerOrderService.getRepairCatalog(serviceId, req.query);
    return ResponseHelper.success(res, result.message, result.data);
}

/*
 * Upload repair garment photos (returns relative Public paths)
 */
async function uploadRepairImages(req, res) {
    const files = req.files || [];
    if (!Array.isArray(files) || files.length === 0) {
        return ResponseHelper.error(res, 'At least one image is required', 'NO_FILES', 400);
    }

    const imageUrls = files.map((file) => {
        const normalized = String(file.path || '').replace(/\\/g, '/');
        const publicIdx = normalized.indexOf('Public/');
        return publicIdx >= 0 ? normalized.slice(publicIdx) : normalized;
    });

    return ResponseHelper.success(res, 'Repair images uploaded successfully', {
        imageUrls,
    });
}

/*
 * Upload "Collect from Outside" pickup location photos (returns relative Public paths)
 */
async function uploadCollectionImages(req, res) {
    const files = req.files || [];
    if (!Array.isArray(files) || files.length === 0) {
        return ResponseHelper.error(res, 'At least one image is required', 'NO_FILES', 400);
    }

    const imageUrls = files.map((file) => {
        const normalized = String(file.path || '').replace(/\\/g, '/');
        const publicIdx = normalized.indexOf('Public/');
        return publicIdx >= 0 ? normalized.slice(publicIdx) : normalized;
    });

    return ResponseHelper.success(res, 'Collection images uploaded successfully', {
        imageUrls,
    });
}

/*
 * Get All Order Status
 */
async function getAllOrderStatus(req, res) {
    const result = await customerOrderService.allOrderStatus();
    return ResponseHelper.success(res, result.message, result.data);
}


/*
 * Cancel Customer Booking with Policy Enforcement
 */
async function cancelCustomerBooking(req, res) {
    const { bookingId, reasonId, reasonText } = req.body;
    const customerId = req.user.id;

    if (!bookingId) {
        throw new customError("Booking ID is required");
    }

    if (!reasonText || reasonText.trim() === '') {
        throw new customError("Cancellation reason is required");
    }

    const result = await cancelBookingService.cancelCustomerBooking(
        bookingId,
        customerId,
        reasonId,
        reasonText
    );

    // Cancelling one order of a recurring series does not stop the series:
    // say so, and say where to switch it off.
    let message = "Booking cancelled successfully";
    try {
        const recurringBookingService = require('../../services/Customer/recurringBookingService');
        const { plan } = await recurringBookingService.findPlanForBooking(bookingId, { customerId });
        if (plan && plan.status === 'active') {
            message = `Booking cancelled. Your ${plan.frequency} plan is still on, so the next order will still be booked. To stop it, go to Profile → Recurring service.`;
            if (result && typeof result === 'object') {
                result.recurringPlan = recurringBookingService.serializeRecurringPlan(plan);
            }
        }
    } catch (_) {
        /* not recurring */
    }

    // Customer credit that paid at booking goes back as credit, not to the card: say so.
    const creditBack = Number(result?.creditReturned) || 0;
    if (creditBack > 0) {
        const { currencySymbolOf, warmCurrencySymbols } = require('../../utils/currencySymbols');
        await warmCurrencySymbols();
        const back = `${currencySymbolOf(result.currency)}${creditBack.toFixed(2)} is back in your credit`;
        message = message === "Booking cancelled successfully"
            ? `Booking cancelled. ${back}.`
            : message.replace("Booking cancelled.", `Booking cancelled. ${back}.`);
    }

    return ResponseHelper.success(res, message, result);
}

/*
 * Pause / resume / cancel customer's recurring frequency plan (not a single booking).
 * Body: { bookingId?, planId?, action: 'pause'|'resume'|'cancel', notes? }
 */
async function updateCustomerRecurringPlan(req, res) {
    const customerId = req.user.id;
    const { bookingId, planId, action, notes, paymentType } = req.body || {};

    if (!bookingId && !planId) {
        throw new ValidationError('bookingId or planId is required');
    }
    if (!action) {
        throw new ValidationError('action is required (pause, resume, or cancel)');
    }

    const recurringBookingService = require('../../services/Customer/recurringBookingService');
    const plan = await recurringBookingService.updateRecurringPlanStatus({
        bookingId: bookingId != null ? Number(bookingId) : null,
        planId: planId != null ? Number(planId) : null,
        customerId,
        action,
        actor: 'customer',
        notes: notes || null,
        paymentType: paymentType || null,
    });

    const messages = {
        pause: 'Recurring service paused. No further orders will be auto-created.',
        resume: 'Recurring service resumed. The next order will be created on schedule.',
        cancel: 'Recurring service cancelled. No further orders will be auto-created.',
    };
    const key = String(action).trim().toLowerCase();

    return ResponseHelper.success(res, messages[key] || 'Recurring plan updated', {
        recurringPlan: plan,
    });
}

/*
 * List customer's recurring frequency plans (profile / settings).
 */
async function listCustomerRecurringPlans(req, res) {
    const customerId = req.user.id;
    const recurringBookingService = require('../../services/Customer/recurringBookingService');
    const plans = await recurringBookingService.listCustomerRecurringPlans(customerId);
    return ResponseHelper.success(res, 'Recurring plans fetched', { plans });
}

/*
 * Get Customer Cancellation History
 */
async function getCustomerCancellationHistory(req, res) {
    const customerId = req.user.id;
    const days = parseInt(req.query.days) || 30;

    const history = await cancelBookingService.getCustomerCancellationHistory(customerId, days);

    return ResponseHelper.success(res, "Cancellation history fetched successfully", history);
}

/*
 * Get Active Policies for Customer (cancellation, reschedule, no-show)
 */
async function getActivePolicies(req, res) {
    const zoneId = req.query.zoneId ? parseInt(req.query.zoneId) : null;
    const result = await activePoliciesService.getActivePolicies(zoneId);
    return ResponseHelper.success(res, "Active policies", result);
}

/*
 * Test Notification
 */
async function testNotification(req, res) {
    // Diagnostics only: a signed-in user can test pushes to their OWN devices.
    // (Before, any user could push any text to any userId and got that user's FCM tokens back.)
    const { title, body, data } = req.body;
    const targetUserId = req.user.id;

    try {
        const notificationData = data && typeof data === "object" ? data : {};
        const result = await sendNotification(
            targetUserId,
            title || "Test Notification",
            body || "This is a test notification",
            notificationData,
            { throwOnFailure: true }
        );

        return res.json(responsefunc("1", "Test notification sent successfully", {
            targetUserId,
            tokenCount: result.tokenCount,
            successCount: result.successCount,
            failureCount: result.failureCount,
            failedTokens: (result.failedTokens || []).map((f) => ({
                token: f?.token ? `${String(f.token).slice(0, 6)}…${String(f.token).slice(-4)}` : null,
                code: f?.code,
                message: f?.message,
                verdict: f?.verdict,
            }))
        }, ""));
    } catch (error) {
        console.error("Error sending test notification:", error);
        return res.status(500).json(responsefunc("0", "Failed to send test notification", {
            error: error.message
        }, ""));
    }
}

/*
 * Test Email - Uses otpMail function (full OTP email template)
 */
/** Test emails go only to the signed-in user's own account email (never to an address from the request). */
async function ownAccountEmail(req) {
    const { users } = require('../../models');
    const row = await users.findByPk(req.user?.id, { attributes: ['id', 'email'] });
    return row?.email || null;
}

async function testEmail(req, res) {
    const { type: rawType } = req.body;
    const type = ['RegisterOTP', 'ForgetPassword'].includes(rawType) ? rawType : 'RegisterOTP';
    const email = await ownAccountEmail(req);

    if (!email) {
        return res.status(400).json(responsefunc("0", "Email is required", {}, ""));
    }

    try {
        console.log("🧪 Testing email via otpMail function...");
        console.log("   Email:", email);
        console.log("   Type:", type);

        // Generate a test OTP
        const testOTP = otpGenerator.generate(4, {
            lowerCaseAlphabets: false,
            upperCaseAlphabets: false,
            specialChars: false
        });


        // Send test email using otpMail (full template)
        await otpMail({
            type: type, // 'RegisterOTP' or 'ForgetPassword'
            email: email,
            OTP: testOTP,
            userName: 'Test User' // Default name for test endpoint
        });

        console.log("✅ Email sent successfully via otpMail");

        return res.json(responsefunc("1", "Test email sent successfully via ZeptoMail API", { 
            email: email,
            otp: testOTP,
            type: type,
            method: "otpMail (full template)"
        }, ""));
    } catch (error) {
        console.error("❌ Error sending test email:", error);
        console.error("   Error details:", error.error || error.message);
        console.error("   Status:", error.status);
        
        return res.status(500).json(responsefunc("0", "Failed to send test email: " + (error.error || error.message), {
            error: error.error || error.message,
            status: error.status,
            details: error.details
        }, ""));
    }
}

/*
 * Test Email API - Direct ZeptoMail API call (simple test)
 */
async function testEmailAPI(req, res) {
    const email = await ownAccountEmail(req);
    const subject = null;
    const html = null;

    if (!email) {
        return res.status(400).json(responsefunc("0", "Email is required", {}, ""));
    }

    try {
        console.log("🧪 Testing email via direct ZeptoMail API...");
        console.log("   Email:", email);
        console.log("   Subject:", subject || "Test Email");

        // Send test email directly via API
        const result = await sendEmailViaAPI({
            to: email,
            subject: subject || "Test Email from Laundry App",
            html: html || '<div><h2>Test Email</h2><p>This is a test email sent via ZeptoMail API.</p><p>If you received this, the email system is working correctly!</p></div>',
            text: "Test Email from Laundry App - This is a test email sent via ZeptoMail API."
        });

        console.log("✅ Email sent successfully via ZeptoMail API");
        console.log("   Request ID:", result.messageId);

        return res.json(responsefunc("1", "Test email sent successfully via ZeptoMail API", { 
            email: email,
            messageId: result.messageId,
            method: "Direct API call",
            data: result.data
        }, ""));
    } catch (error) {
        console.error("❌ Error sending test email via API:", error);
        console.error("   Error details:", error.error || error.message);
        console.error("   Status:", error.status);
        
        return res.status(500).json(responsefunc("0", "Failed to send test email: " + (error.error || error.message), {
            error: error.error || error.message,
            status: error.status,
            details: error.details
        }, ""));
    }
}
//!---------------------------------Recurring functions------------------------>>>>>
async function addressAdder(
    addNew,
    address,
    type,
    userId,
    addressId,
    cityId,
    countryId
) {
    console.log("Address Data------>", address.lat);
    console.log("Address Data------>", address.lng);
    console.log("City ID----------->", cityId);
    console.log("Country ID-------->", countryId);

    if (addNew) {
        await addressDb.update({ isDefault: false }, { where: { userId } });

        const dropOffAddressData = await addressDb.create({
            ...address,
            userId,
            type,
            cityId,
            countryId,
            isDefault: true,
        });

        if (address.save) {
            await addressDb.update(
                {
                    userId,
                    type,
                    cityId,
                    countryId,
                },
                { where: { id: dropOffAddressData.id } }
            );
        }

        return dropOffAddressData.id;
    } else {
        return addressId;
    }
}

let responsefunc = (status, message, data, error) => {
    return {
        status: `${status}`,
        message: `${message}`,
        data: data,
        error: `${error}`,
    };
};

async function findZones(lat, lng) {
    const { findZones: resolveZonesShared } = require("../../utils/findZones");
    const findZone = await resolveZonesShared(lat, lng);
    if (!findZone || findZone.length === 0) {
        throw new customError("No Zone found for these lat,lngs and coordinates");
    }
    return findZone;
}


//!--------------------------------------------------------------------------------------------------------------->>>

/**
 * ====================================
 * POSTCODE ADDRESS LOOKUP ENDPOINTS
 * ====================================
 */

/**
 * Get addresses by UK postcode using getAddress.io API
 * @route GET /api/customer/postcode/:postcode
 * @access Private (Customer only)
 * @param {string} postcode - UK postcode parameter (e.g., "SW1A1AA")
 * @returns {Object} - List of addresses for the given postcode with coordinates
 * @description Fetches all addresses associated with a UK postcode for address selection during booking
 */
const autocompletePostcode = async (req, res) => {
    const query = req.query.q || req.query.query || "";

    const result = await customerPostcodeService.autocompletePostcode(query);

    return res.json({
        status: "1",
        message: "Postcode suggestions fetched successfully",
        statusCode: 200,
        data: result,
        error: "",
        timestamp: new Date().toISOString(),
    });
};

const getAddressesByPostcode = async (req, res) => {
    const { postcode } = req.params;
    
    if (!postcode) {
        throw new customError('Postcode is required', 400);
    }

    const actorId = getPostcodeActorId(req);
    const result = await customerPostcodeService.getAddressesByPostcode(postcode, actorId);
    
    return res.json({
        status: "1",
        message: "Addresses fetched successfully",
        statusCode: 200,
        data: result,
        error: "",
        timestamp: new Date().toISOString()
    });
};

/**
 * Get specific address details by postcode and index
 * @route GET /api/customer/postcode/:postcode/address/:index
 * @access Private (Customer only)
 * @param {string} postcode - UK postcode parameter
 * @param {number} index - Address index from the address list
 * @returns {Object} - Specific address details with coordinates
 * @description Retrieves detailed information for a specific address after customer selection
 */
const getAddressById = async (req, res) => {
    const { postcode, index } = req.params;
    
    if (!postcode) {
        throw new customError('Postcode is required', 400);
    }
    
    if (!index) {
        throw new customError('Address index is required', 400);
    }
    
    const actorId = getPostcodeActorId(req);
    const result = await customerPostcodeService.getAddressById(postcode, index, actorId);
    
    return res.json({
        status: "1",
        message: "Address details fetched successfully",
        statusCode: 200,
        data: result,
        error: "",
        timestamp: new Date().toISOString()
    });
};

/**
 * Validate UK postcode format
 * @route POST /api/customer/postcode/validate
 * @access Private (Customer only)
 * @body {string} postcode - UK postcode to validate
 * @returns {Object} - Validation result with normalized postcode
 * @description Validates UK postcode format before making API calls
 */
const validatePostcode = async (req, res) => {
    const { postcode } = req.body;
    
    if (!postcode) {
        throw new customError('Postcode is required', 400);
    }

    const result = await customerPostcodeService.verifyPostcodeWithPostcodesIo(postcode);
    
    return res.json({
        status: "1",
        message: result.message,
        statusCode: 200,
        data: result,
        error: "",
        timestamp: new Date().toISOString()
    });
};

/*
 * Reschedule Customer Booking with Policy Enforcement
 */
async function rescheduleCustomerBooking(req, res) {
    const {
        bookingId,
        collectionDate,
        collectionTimeFrom,
        collectionTimeTo,
        deliveryDate,
        deliveryTimeFrom,
        deliveryTimeTo,
        reasonText,
        services,
        preferencesArray,
        totalBags,
        sameBagForAllServices,
        totalItems,
        rescheduleType,
    } = req.body;

    const customerId = req.user.id;

    if (!bookingId) {
        throw new customError("Booking ID is required", 400);
    }
    if (!collectionDate || !collectionTimeFrom || !collectionTimeTo) {
        throw new customError("New collection date and time slot are required", 400);
    }
    if (!deliveryDate || !deliveryTimeFrom || !deliveryTimeTo) {
        throw new customError("New delivery date and time slot are required", 400);
    }

    const result = await rescheduleBookingService.rescheduleCustomerBooking(
        bookingId,
        customerId,
        {
            collectionDate,
            collectionTimeFrom,
            collectionTimeTo,
            deliveryDate,
            deliveryTimeFrom,
            deliveryTimeTo,
            totalBags,
            sameBagForAllServices,
            totalItems,
            rescheduleType,
        },
        reasonText,
        services,
        preferencesArray
    );

    return ResponseHelper.success(res, "Booking rescheduled successfully", result);
}

/*
 * Get Customer Reschedule History
 */
async function getCustomerRescheduleHistory(req, res) {
    const customerId = req.user.id;
    const days = parseInt(req.query.days) || 30;

    const history = await rescheduleBookingService.getCustomerRescheduleHistory(customerId, days);

    return ResponseHelper.success(res, "Reschedule history fetched successfully", history);
}

/*
 * Get Home Screen Config
 * Returns delivery window, min order, service fee, and no-show fee for the home screen info cards
 */
async function getHomeConfig(req, res) {
    const lat = req.query.lat ?? req.body?.lat;
    const lng = req.query.lng ?? req.body?.lng;
    const result = await customerOrderService.getHomeConfig({ lat, lng });
    try {
        const zoneId = result.data?.zone?.id;
        const bannersResult = await bannerService.getActiveBannersForCustomer({
            zoneId,
            showOnHome: true,
        });
        result.data.banners = bannersResult.data?.banners || [];
    } catch (err) {
        console.error('getHomeConfig banners:', err.message);
        result.data.banners = [];
    }
    return ResponseHelper.success(res, result.message, result.data);
}

/*
 * Apply / validate a coupon code before checkout.
 * POST /customer/applyCoupon
 * Body: { code, zoneId?, laundryCartAmount?, serviceIds? }
 * serviceIds (optional): the services chosen so far; a code for other services is turned away.
 *
 * Enterprise: reserves the promo only. Discount money applies at invoice.
 * Pay Now / prepaid is never reduced. Legacy orderAmount is ignored.
 */
async function applyCoupon(req, res) {
    const { code, laundryCartAmount, zoneId } = req.body;
    const userId = req.user.id;

    const couponService = require('../../services/Customer/couponService');

    let laundry = 0;
    if (laundryCartAmount != null && laundryCartAmount !== '') {
        laundry = parseFloat(laundryCartAmount);
        if (!Number.isFinite(laundry) || laundry < 0) {
            throw new ValidationError('laundryCartAmount must be a non-negative number');
        }
    }

    const resolvedZoneId = zoneId ?? req.body?.zone?.id;
    // One code box: a Promotions code (flag on for the zone) answers in the legacy shape below.
    const bookingPromotionService = require('../../services/promotions/bookingPromotionService');
    const serviceIds = Array.isArray(req.body?.serviceIds) ? req.body.serviceIds : undefined;
    // A friend's referral code (services/referrals/referralService.js) works in the same box.
    let result = await bookingPromotionService.referralCheckoutOffer({
        code,
        customerId: userId,
        zoneId: resolvedZoneId,
        laundryCartAmount: laundry,
        serviceIds,
    });
    if (!result) {
        await bookingPromotionService.assertLegacyCodeAllowed(code, resolvedZoneId);
        result = (await bookingPromotionService.usesPromotionCode(code, resolvedZoneId))
            ? await bookingPromotionService.validateCodeForCheckout({
                  code,
                  customerId: userId,
                  zoneId: resolvedZoneId,
                  laundryCartAmount: laundry,
                  serviceIds,
              })
            : await couponService.validateCoupon(code, laundry, userId, {
                  zoneId: resolvedZoneId,
              });
    }

    return ResponseHelper.success(res, result.customerMessage || 'Coupon reserved', {
        couponId: result.couponId,
        discountAmt: 0,
        finalAmount: result.finalAmount,
        discountType: result.couponData.discountType,
        discountValue: result.couponData.discountValue,
        code: result.couponData.code,
        laundryCartAmount: result.laundryCartAmount,
        minOrderAmount: result.minOrderAmount,
        minOrderDeferred: true,
        appliesAt: 'invoice',
        appliesTo: result.appliesTo,
        prepaidUnchanged: true,
        zoneScope: result.zoneScope,
        zoneIds: result.zoneIds,
        customerMessage: result.customerMessage,
        // Promotions code only (new optional field): ready badge text, e.g. "20% OFF (up to £10.00)".
        offerLabel: result.offerLabel,
        // New optional field: the code was a friend's referral code (the offer is automatic).
        ...(result.referral ? { referral: true } : {}),
    });
}

async function getActiveBanners(req, res) {
    const result = await bannerService.getActiveBannersForCustomer(req.query);
    return ResponseHelper.success(res, result.message, result.data);
}

async function getAccountDeletionReasons(req, res) {
    const reasons = await accountDeletionReasonService.getAll({ activeOnly: true });
    return ResponseHelper.success(res, 'Account deletion reasons retrieved successfully', reasons);
}

module.exports = {
    createBooking,
    onHoldCustomerShow,
    allBookings,
    bookingDetailsById,
    trackOrder,
    customerResponseUpdate,
    getPrefrencesValues,
    //---------Services----------//
    allServices,
    serviceDetail,
    addOnServicesForEstimate,
    //---Customer Addresses----//
    customerAddresses,
    updateBookingUpfrontAmount,
    fetchZoneAndCharges,
    outstandingFees,
    getBookingSlots,
    createIntentUsingStripe,
    getOnHoldBookings,
    updateCustomerResponseForOnHoldBooking,
    getOnHoldBookingsForCustomer,
    testNotification,
    testEmail,
    testEmailAPI,
    getAllServiceWithPreferenceDetails,
    getRepairCatalog,
    uploadRepairImages,
    uploadCollectionImages,
    getAllOrderStatus,
    cancelCustomerBooking,
    updateCustomerRecurringPlan,
    listCustomerRecurringPlans,
    getCustomerCancellationHistory,
    getActivePolicies,
    //---Customer Postcode Address Lookup----//
    autocompletePostcode,
    getAddressesByPostcode,
    getAddressById,
    validatePostcode,
    //---Reschedule Booking----//
    rescheduleCustomerBooking,
    getCustomerRescheduleHistory,
    //---Home Config----//
    getHomeConfig,
    //---Coupon----//
    applyCoupon,
    //---Banners----//
    getActiveBanners,
    getAccountDeletionReasons,
};
