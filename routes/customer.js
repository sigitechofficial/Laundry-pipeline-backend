const express=require('express')
const router =express()
const customerAuthControllers=require('../controllers/Customer/customerAuth')
const customerOtherController=require('../controllers/Customer/customerOrders')
const customerPaymentMethodsController=require('../controllers/Customer/customerPaymentMethods')
const shopReviewController=require('../controllers/Customer/shopReviewController')
const extraTipController=require('../controllers/Customer/extraTipController')
const adminController=require('../controllers/Admin/admin')
const asyncMiddleware=require('../middlewares/asyncHandler')
const { otpIssueIpLimit, otpVerifyIpLimit, passwordResetIpLimit } = require('../middlewares/otpRateLimit')
const multer=require('multer')
const path=require('path')
const crypto=require('crypto')
const validateAccessToken=require('../middlewares/accessToken')
const customerPromotionController = require('../controllers/Customer/promotionController')
const { promoCodeRateLimit, promoEvaluateRateLimit, referralRateLimit } = require('../middlewares/promotionRateLimit')
const customerReferralController = require('../controllers/Customer/referralController')
const validateGuestAccessToken=require('../middlewares/guestAccessToken')
const validateAccessTokenOrGuest=require('../middlewares/accessTokenOrGuest')
// A route that names a booking answers only for the signed-in customer's own (404 otherwise).
const ownBooking=require('../middlewares/requireOwnBooking').requireOwnBooking()
const {
    postcodeAutocompleteRateLimit,
    postcodeValidateRateLimit,
} = require('../middlewares/postcodeRateLimit')
const { route } = require('./driver')
const { createDestinationDirectory } = require('../utils/destination')

//!Multer Middlewares
const uploadProfilePic=multer.diskStorage({
    destination:(req,file,cb)=>{
        createDestinationDirectory('./Public/Profile', cb)
    },
    filename:(req,file,cb)=>{
        cb(null,'profile- '+ req?.user?.id + "- "+ Date.now() + path.extname(file.originalname))
    }
})

const uploadProfile=multer({
    storage:uploadProfilePic
})

const uploadRepairImageStorage = multer.diskStorage({
    destination: (req, file, cb) => {
        createDestinationDirectory('./Public/repairImages', cb)
    },
    filename: (req, file, cb) => {
        cb(
            null,
            `repair-${req?.user?.id || 'guest'}-${Date.now()}-${Math.round(Math.random() * 1e6)}${path.extname(file.originalname)}`
        )
    },
})

const CUSTOMER_IMAGE_EXTS = new Set([
    '.jpg',
    '.jpeg',
    '.png',
    '.webp',
    '.gif',
    '.heic',
    '.heif',
])

const customerImageFileFilter = (req, file, cb) => {
    const mime = String(file.mimetype || '').toLowerCase()
    const ext = path.extname(file.originalname || '').toLowerCase()
    const isImageMime = mime.startsWith('image/')
    // GetConnect defaults MultipartFile contentType to application/octet-stream
    const isLikelyImageBinary =
        (mime === 'application/octet-stream' || !mime) &&
        (CUSTOMER_IMAGE_EXTS.has(ext) || !ext)
    if (!isImageMime && !isLikelyImageBinary) {
        return cb(new Error('Only image uploads are allowed'))
    }
    cb(null, true)
}

const uploadRepairImages = multer({
    storage: uploadRepairImageStorage,
    limits: { fileSize: 8 * 1024 * 1024, files: 5 },
    fileFilter: customerImageFileFilter,
})

// "Collect from Outside" pickup location photos. Random names so URLs can't be guessed.
const uploadCollectionImageStorage = multer.diskStorage({
    destination: (req, file, cb) => {
        createDestinationDirectory('./Public/collectionImages', cb)
    },
    filename: (req, file, cb) => {
        const ext = path.extname(file.originalname || '').toLowerCase()
        cb(null, `${crypto.randomUUID()}${CUSTOMER_IMAGE_EXTS.has(ext) ? ext : '.jpg'}`)
    },
})

const uploadCollectionImages = multer({
    storage: uploadCollectionImageStorage,
    limits: { fileSize: 8 * 1024 * 1024, files: 3 },
    fileFilter: customerImageFileFilter,
})





//!---------------------------------Modeule Authentication and Authorization----------------------------//
//complete registration of customer
router.post('/registerCustomer',uploadProfile.single('profileImage'),asyncMiddleware(customerAuthControllers.registerCustomerWithOTP))
//verify otp for registration
router.post('/verifyOTpSignUp',otpVerifyIpLimit,asyncMiddleware(customerAuthControllers.verifyOTpSignUp))
//User login
router.post('/loginUser',asyncMiddleware(customerAuthControllers.loginUser))
//forgot password request through otp send to mail
router.post('/forgetPasswordRequest',otpIssueIpLimit,asyncMiddleware(customerAuthControllers.forgetPasswordRequest))
//Verify OTP to change password
router.post('/verifyOTPforPassword',otpVerifyIpLimit,asyncMiddleware(customerAuthControllers.verifyOTPforPassword))
//Change Password
router.post('/changePasswordOTP',passwordResetIpLimit,asyncMiddleware(customerAuthControllers.changePasswordOTP))
//logout user and destroy the Token in redis
router.get('/logout',validateAccessToken,asyncMiddleware(customerAuthControllers.logout))
// App reports its current push token (start + token refresh)
router.post('/deviceToken',validateAccessToken,asyncMiddleware(customerAuthControllers.updateDeviceToken))
// Delete own customer account
router.post('/deleteAccount',validateAccessToken,asyncMiddleware(customerAuthControllers.deleteAccount))
//Session Api (registered customer or guest JWT)
router.get("/session", validateAccessTokenOrGuest, asyncMiddleware(customerAuthControllers.session))
// Guest (no DB row): JWT + Redis — does not use validateAccessToken / users table
router.post('/guest/start', asyncMiddleware(customerAuthControllers.startGuestSession))
router.get('/guest/session', validateGuestAccessToken, asyncMiddleware(customerAuthControllers.guestSession))
router.get('/guest/logout', validateGuestAccessToken, asyncMiddleware(customerAuthControllers.guestLogout))
//Resend OTP
router.post('/resendOTP',otpIssueIpLimit,asyncMiddleware(customerAuthControllers.resendOTP))
//!------------------------------------Drawer-------------------------------//
//get Profile
router.get('/getUserProfile',validateAccessToken,asyncMiddleware(customerAuthControllers.getUserProfile));
//Update Customer Profile
router.patch("/updateUserProfile",validateAccessToken,uploadProfile.single('profileImage'),asyncMiddleware(customerAuthControllers.updateUserProfile))
//Change password from the profile (asks for the current one)
router.patch("/changePassword",passwordResetIpLimit,validateAccessToken,asyncMiddleware(customerAuthControllers.changePassword))
//Customer Addresses
router.get('/customerAddresses',validateAccessToken,asyncMiddleware(customerOtherController.customerAddresses))
//!------------------------------Customer Booking--------------------------//
//create Booking
router.post('/createBooking',validateAccessToken,asyncMiddleware(customerOtherController.createBooking))
//Customer All Bookings
router.get('/allBookings',validateAccessToken,asyncMiddleware(customerOtherController.allBookings))
//Customer Specific Booking
router.get('/bookingDetailsById',validateAccessToken,ownBooking,asyncMiddleware(customerOtherController.bookingDetailsById))
//Customer detailed track order timeline
router.get('/trackOrder',validateAccessToken,ownBooking,asyncMiddleware(customerOtherController.trackOrder))
// Live map tracking bootstrap (Firebase RTDB custom token)
const liveTrackingController = require('../controllers/liveTrackingController')
router.get('/live-tracking/:bookingId',validateAccessToken,ownBooking,asyncMiddleware(liveTrackingController.getCustomerLiveTracking))
//Custome Response Update and Evemt Sent To Agent
router.patch('/customerResponseUpdate',validateAccessToken,ownBooking,asyncMiddleware(customerOtherController.customerResponseUpdate))

//!------------------------------ Customer OnHold Show--------------------------//
//on Hold Customer Reason Show
router.get('/onHoldCustomerShow',validateAccessToken,ownBooking,asyncMiddleware(customerOtherController.onHoldCustomerShow))
//on Hold Customer Update
router.patch('/customerUpdateResponse',validateAccessToken,asyncMiddleware(customerOtherController.customerUpdateResponse))
//!----------------------------Customer Services---------------------//
//get All Services
router.get('/allServices',asyncMiddleware(customerOtherController.allServices))
//Get Specific Service Detail (registered or guest)
router.get('/serviceDetail',asyncMiddleware(customerOtherController.serviceDetail))
// Add-on services with zone prices, for the price estimate (registered or guest)
router.get('/addOnServices',asyncMiddleware(customerOtherController.addOnServicesForEstimate))
// Public support contact (email, phone, help URL, hours) — from DB
router.get('/supportContact', asyncMiddleware(async (req, res) => {
    req.query.audience = req.query.audience || 'customer';
    return adminController.getSupportContact(req, res);
}))
router.get('/accountDeletionReasons', asyncMiddleware(customerOtherController.getAccountDeletionReasons))

//!----------------------------Shop Reviews---------------------//
router.get('/reviewReasonCodes', asyncMiddleware(shopReviewController.getReviewReasonCodes))
router.get('/pendingShopReviews', validateAccessToken, asyncMiddleware(shopReviewController.getPendingShopReviews))
router.get('/bookings/:bookingId/reviewEligibility', validateAccessToken, ownBooking, asyncMiddleware(shopReviewController.getReviewEligibility))
router.get('/bookings/:bookingId/extra-tip', validateAccessToken, ownBooking, asyncMiddleware(extraTipController.getExtraTipEligibility))
router.post('/bookings/:bookingId/extra-tip', validateAccessToken, ownBooking, asyncMiddleware(extraTipController.addExtraTip))
router.post('/shopReviews', validateAccessToken, asyncMiddleware(shopReviewController.createShopReview))
router.get('/shops/:businessInfoId/reviews', asyncMiddleware(shopReviewController.getShopReviews))

//Get Preferences
router.get('/getPrefrencesValues',validateAccessToken,asyncMiddleware(customerOtherController.getAllServiceWithPreferenceDetails))
//Get Intent 
router.get('/updateBookingUpfrontAmount',validateAccessToken,ownBooking,asyncMiddleware(customerOtherController.updateBookingUpfrontAmount))
//fetch Zone and Charges (registered or guest)
router.get('/fetchZoneAndCharges',validateAccessTokenOrGuest,asyncMiddleware(customerOtherController.fetchZoneAndCharges))
router.get('/outstandingFees', validateAccessToken, asyncMiddleware(customerOtherController.outstandingFees))
router.get('/bookingSlots',validateAccessTokenOrGuest,asyncMiddleware(customerOtherController.getBookingSlots))
//Create Intent Using Stripe
router.post('/createIntentUsingStripe',validateAccessToken,asyncMiddleware(customerOtherController.createIntentUsingStripe))

//!----------------------------Payment Methods (saved cards)---------------------//
// List all cards (multiple shown; one isDefault / active)
router.get(
    '/payment-methods',
    validateAccessToken,
    asyncMiddleware(customerPaymentMethodsController.listPaymentMethods)
);
// SetupIntent clientSecret for adding a new card (no charge)
router.post(
    '/payment-methods/setup-intent',
    validateAccessToken,
    asyncMiddleware(customerPaymentMethodsController.createPaymentMethodSetupIntent)
);
// After SetupIntent confirm: attach + Option A set as active + sync open bookings
router.post(
    '/payment-methods',
    validateAccessToken,
    asyncMiddleware(customerPaymentMethodsController.addAndActivatePaymentMethod)
);
// Switch active card among saved cards
router.patch(
    '/payment-methods/default',
    validateAccessToken,
    asyncMiddleware(customerPaymentMethodsController.setDefaultPaymentMethod)
);
// Remove a saved card (if active, another becomes active if any remain)
router.delete(
    '/payment-methods/:paymentMethodId',
    validateAccessToken,
    asyncMiddleware(customerPaymentMethodsController.removePaymentMethod)
);
// Route to get all on-hold bookings for a given booking ID
router.get('/getOnHoldBookings/:bookingId', validateAccessToken, ownBooking,asyncMiddleware(customerOtherController.getOnHoldBookings));
// Route to update customer response for on-hold booking
router.patch('/updateCustomerResponseForOnHoldBooking', validateAccessToken, ownBooking,asyncMiddleware(customerOtherController.updateCustomerResponseForOnHoldBooking));
// Route to get all bookings with on-hold status for a specific customer
// Automatic WhatsApp order updates: on (default) or off for this customer
const whatsappPreferenceController = require('../controllers/Customer/whatsappPreference');
router.get('/whatsapp-preference', validateAccessToken, asyncMiddleware(whatsappPreferenceController.getWhatsAppPreference));
router.put('/whatsapp-preference', validateAccessToken, asyncMiddleware(whatsappPreferenceController.updateWhatsAppPreference));
router.get('/getOnHoldBookingsForCustomer', validateAccessToken, asyncMiddleware(customerOtherController.getOnHoldBookingsForCustomer));
// Route to test sending notifications
router.post('/testNotification', validateAccessToken, asyncMiddleware(customerOtherController.testNotification));
// Route to test sending emails (uses otpMail with full template)
router.post('/testEmail', validateAccessToken, asyncMiddleware(customerOtherController.testEmail));
// Route to test sending emails directly via ZeptoMail API (simple test)
router.post('/testEmailAPI', validateAccessToken, asyncMiddleware(customerOtherController.testEmailAPI));
// Route to get all service with preference details (registered or guest)
router.get('/getAllServiceWithPreferenceDetails/:serviceId', validateAccessTokenOrGuest, asyncMiddleware(customerOtherController.getAllServiceWithPreferenceDetails));
// Repair / alteration catalog for a service
router.get('/repairCatalog/:serviceId', validateAccessTokenOrGuest, asyncMiddleware(customerOtherController.getRepairCatalog));
// Upload repair garment photos
router.post(
    '/uploadRepairImages',
    validateAccessToken,
    uploadRepairImages.array('images', 5),
    asyncMiddleware(customerOtherController.uploadRepairImages)
);
// Upload "Collect from Outside" pickup location photos (paths go in createBooking.collectionImageUrls)
router.post(
    '/uploadCollectionImages',
    validateAccessToken,
    uploadCollectionImages.array('images', 3),
    asyncMiddleware(customerOtherController.uploadCollectionImages)
);
//Get All Order Status
router.get('/getAllOrderStatus', validateAccessToken, asyncMiddleware(customerOtherController.getAllOrderStatus));
//Cancel Customer Booking with Policy Enforcement
router.post('/cancelBooking', validateAccessToken, ownBooking, asyncMiddleware(customerOtherController.cancelCustomerBooking));
// Pause / resume / cancel recurring frequency plan (series, not single booking)
router.post(
    '/recurringPlan',
    validateAccessToken,
    asyncMiddleware(customerOtherController.updateCustomerRecurringPlan)
);
router.get(
    '/recurringPlans',
    validateAccessToken,
    asyncMiddleware(customerOtherController.listCustomerRecurringPlans)
);
// The order's pickup and delivery for "Add to calendar"
router.get(
    '/bookings/:bookingId/calendar',
    validateAccessToken,
    ownBooking,
    asyncMiddleware(require('../controllers/calendarController').customerBookingCalendar)
);
// Every order of the recurring series this order belongs to (the start order first)
router.get(
    '/bookings/:bookingId/recurringSeries',
    validateAccessToken,
    ownBooking,
    asyncMiddleware(require('../controllers/recurringTipController').customerSeries)
);
// Change or remove (amount 0) the tip of a recurring series
router.post(
    '/recurringPlan/tip',
    validateAccessToken,
    asyncMiddleware(require('../controllers/recurringTipController').customerSetTip)
);
//Get Customer Cancellation History
router.get('/cancellationHistory', validateAccessToken, asyncMiddleware(customerOtherController.getCustomerCancellationHistory));
//Get Active Policies (cancellation, reschedule, no-show)
router.get('/getActivePolicies', validateAccessToken, asyncMiddleware(customerOtherController.getActivePolicies));
//Reschedule Customer Booking with Policy Enforcement
router.post('/rescheduleBooking', validateAccessToken, ownBooking, asyncMiddleware(customerOtherController.rescheduleCustomerBooking));
//Get Customer Reschedule History
router.get('/rescheduleHistory', validateAccessToken, asyncMiddleware(customerOtherController.getCustomerRescheduleHistory));

//!----------------------------Home Screen Config---------------------//
//Get home screen config (delivery, min order, service fee, no-show fee).
//The fees depend only on the zone of the given coordinates, so a guest session reads them too.
router.get('/getHomeConfig', validateAccessTokenOrGuest, asyncMiddleware(customerOtherController.getHomeConfig))

//!----------------------------Coupon---------------------//
//Validate and apply a coupon code (returns discount amount and final total)
router.post('/applyCoupon', validateAccessToken, asyncMiddleware(customerOtherController.applyCoupon))

//!----------------------------Enterprise Promotions (Customer)---------------------//
// Context (customer history, prices, clock) is built server-side; see services/promotions/contextBuilder.js
router.get('/promotions/offers', validateAccessToken, asyncMiddleware(customerPromotionController.offers))
router.get('/credit', validateAccessToken, asyncMiddleware(customerPromotionController.credit))
router.get('/credit/booking-quote', validateAccessToken, asyncMiddleware(customerPromotionController.creditBookingQuote))
router.post('/promotions/validate-code', validateAccessToken, promoCodeRateLimit, asyncMiddleware(customerPromotionController.validateCode))
router.post('/promotions/evaluate', validateAccessToken, promoEvaluateRateLimit, asyncMiddleware(customerPromotionController.evaluate))

// Refer a friend (services/referrals/referralService.js, docs/REFERRALS.md)
router.get('/referral/check', referralRateLimit, asyncMiddleware(customerReferralController.check))
router.get('/referral', validateAccessToken, asyncMiddleware(customerReferralController.mine))
router.post('/referral/apply', validateAccessToken, referralRateLimit, asyncMiddleware(customerReferralController.apply))

//!----------------------------Banners---------------------//
//Get active banners for customer (optionally filter by zoneId or showOnHome)
router.get('/getBanners', asyncMiddleware(customerOtherController.getActiveBanners))

//!----------------------------Customer Postcode Address Lookup---------------------//
// Free postcode suggestions (postcodes.io)
router.get(
    '/postcode/autocomplete',
    validateAccessTokenOrGuest,
    postcodeAutocompleteRateLimit,
    asyncMiddleware(customerOtherController.autocompletePostcode)
);
// Free postcode verify (postcodes.io)
router.post(
    '/postcode/validate',
    validateAccessTokenOrGuest,
    postcodeValidateRateLimit,
    asyncMiddleware(customerOtherController.validatePostcode)
);
// Paid address list (Ideal Postcodes) — must be after /autocomplete
router.get(
    '/postcode/:postcode/address/:index',
    validateAccessTokenOrGuest,
    asyncMiddleware(customerOtherController.getAddressById)
);
router.get(
    '/postcode/:postcode',
    validateAccessTokenOrGuest,
    asyncMiddleware(customerOtherController.getAddressesByPostcode)
);

//!---------------------------------Support tickets---------------------------------//
const supportTicketController = require('../controllers/supportTicketController')
const supportPhotos = require('../services/support/supportFiles').multerUpload(multer, 10)
router.get('/support/setup', validateAccessToken, asyncMiddleware(supportTicketController.customerSetup))
router.get('/support/orders', validateAccessToken, asyncMiddleware(supportTicketController.customerOrders))
router.get('/support/tickets', validateAccessToken, asyncMiddleware(supportTicketController.customerList))
router.post('/support/tickets', validateAccessToken, supportPhotos.array('photos', 10), asyncMiddleware(supportTicketController.customerCreate))
router.get('/support/tickets/:ticketId', validateAccessToken, asyncMiddleware(supportTicketController.customerGet))
router.post('/support/tickets/:ticketId/messages', validateAccessToken, supportPhotos.array('photos', 10), asyncMiddleware(supportTicketController.customerReply))
router.post('/support/tickets/:ticketId/solved', validateAccessToken, asyncMiddleware(supportTicketController.customerConfirm))

module.exports=router
