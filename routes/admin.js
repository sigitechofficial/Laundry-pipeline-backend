const express = require('express')
const router = express()
const asyncMiddleware = require('../middlewares/asyncHandler')
const adminController = require('../controllers/Admin/admin')
const adminAuth = require('../controllers/Admin/adminAuth')
const reportsController = require('../controllers/Admin/reports')
const multer = require('multer')
const path = require('path')
const validateAccessToken = require('../middlewares/adminValidateToken')
const adminSignInRateLimit = require('../middlewares/adminSignInRateLimit')
const checkPermission = require('../middlewares/checkPermission')
const enforceAdminZoneScope = require('../middlewares/enforceAdminZoneScope')
const requireRecordInZone = require('../middlewares/requireRecordInZone')
const { markPlatformAdminRequest } = require('../middlewares/platformAdminContext')
const { createDestinationDirectory } = require('../utils/destination')
const { ValidationError } = require('../middlewares/universalErrorHandler')
const agentController = require("../controllers/Agent/agents");
const couponController = require('../controllers/Admin/couponController');
const bannerController = require('../controllers/Admin/bannerController');
const agentSettlementController = require('../controllers/Admin/agentSettlementController');
const invoicePaymentFailureController = require('../controllers/Admin/invoicePaymentFailureController');
const adminRefundController = require('../controllers/Admin/adminRefundController');
const actionRequiredOrdersController = require('../controllers/Admin/actionRequiredOrdersController');
const notifyLogsController = require('../controllers/Admin/notifyLogsController');
const adminPushNotificationController = require('../controllers/Admin/adminPushNotificationController');
const appReleaseController = require('../controllers/appReleaseController');
const adminAlertPreferencesController = require('../controllers/Admin/adminAlertPreferencesController');
const runtimeSettingsController = require('../controllers/Admin/runtimeSettingsController');
const revenueRampController = require('../controllers/Admin/revenueRampController');
const serviceComparisonController = require('../controllers/Admin/serviceComparisonController');
const shopReviewController = require('../controllers/Admin/shopReviewController');
const mapsGeocodeController = require('../controllers/Admin/mapsGeocodeController');
const geminiController = require('../controllers/Admin/geminiController');
const zoneCatalogController = require('../controllers/Admin/zoneCatalogController');
const shopRevenueController = require('../controllers/Admin/shopRevenueController');
const shopCustomersController = require('../controllers/Admin/shopCustomersController');
const shopPrinterController = require('../controllers/Admin/shopPrinterController');
const shopBusinessInformationController = require('../controllers/Admin/shopBusinessInformationController');
const serviceDiscountController = require('../controllers/Admin/serviceDiscountController');
const campaignController = require('../controllers/Admin/campaignController');
const promotionController = require('../controllers/Admin/promotionController');


//!-------------------------------------Multer Middlewares---------------------//
const UPLOAD_FILE_SIZE_BYTES = 5 * 1024 * 1024;

//upload Vehicle Type Image
const uploadVehicleType = multer.diskStorage({
    destination: (req, file, cb) => {
        const destinationPath = `./Public/Images/VehicleTypes`;

        createDestinationDirectory(destinationPath, cb)
    },
    filename: (req, file, cb) => {
        cb(null, 'vehicleImage-' + req.body.title + '-' + Date.now() + path.extname(file.originalname))
    }
})
const uploadVehicleTypeImage = multer({
    storage: uploadVehicleType,
    limits: { fileSize: UPLOAD_FILE_SIZE_BYTES },
});


//Upload Country Images
const uploadCountryflagImg = multer.diskStorage({
    destination: (req, file, cb) => {
        const destinationPath = `./Public/Images/CountryFlags`;
        createDestinationDirectory(destinationPath, cb)
    },
    filename: (req, file, cb) => {
        cb(null, 'flagImg-' + req.body.shortName + '-' + Date.now() + path.extname(file.originalname))
    }
})

const uploadFlagImg = multer({
    storage: uploadCountryflagImg,
    limits: { fileSize: UPLOAD_FILE_SIZE_BYTES },
})

//On-hold photos added by the office (same folder as the shop's)
const uploadAdminOnHoldImages = multer({
    storage: multer.diskStorage({
        destination: (req, file, cb) => createDestinationDirectory('./Public/onHoldImages', cb),
        filename: (req, file, cb) => {
            cb(null, `onHoldImg-admin-${req?.user?.id || 0}-${Date.now()}-${Math.round(Math.random() * 1e6)}${path.extname(file.originalname)}`);
        },
    }),
    limits: { fileSize: UPLOAD_FILE_SIZE_BYTES },
    fileFilter: (req, file, cb) => {
        if (/^image\//.test(file.mimetype || '')) return cb(null, true);
        return cb(new ValidationError('On-hold photos must be images'));
    },
});

//Category Image Multer
const uploadCategoryPic = multer.diskStorage({
    destination: (req, file, cb) => {
        const destinationPath = './Public/CategoryImages';
        // Call the function to create the destination directory
        createDestinationDirectory(destinationPath, cb);
    },
    filename: (req, file, cb) => {
        cb(null, `CategoriesImg-${Date.now()}${path.extname(file.originalname)}`);
    },
});

const uploadcategoryImage = multer({
    storage: uploadCategoryPic,
    limits: { fileSize: UPLOAD_FILE_SIZE_BYTES },
})


//Service Image Multer
const uploadServicePic = multer.diskStorage({
    destination: (req, file, cb) => {
        const destinationPath = './Public/serviceImages';
        createDestinationDirectory(destinationPath, cb);
    },
    filename: (req, file, cb) => {
        cb(null, `ServiceImg-${Date.now()}${path.extname(file.originalname)}`);
    },
});

const uploadServiceImage = multer({
    storage: uploadServicePic,
    limits: { fileSize: UPLOAD_FILE_SIZE_BYTES },
})

//Driver Profile Image Multer
const uploadDriverProfilePic = multer.diskStorage({
    destination: (req, file, cb) => {
        const destinationPath = './Public/Profile';
        createDestinationDirectory(destinationPath, cb);
    },
    filename: (req, file, cb) => {
        cb(null, `Driver-Profile${Date.now()}${path.extname(file.originalname)}`);
    },
});

const uploadDriverProfile = multer({
    storage: uploadDriverProfilePic,
    limits: { fileSize: UPLOAD_FILE_SIZE_BYTES },
})

//Blog Image Multer
const uploadBlogPic = multer.diskStorage({
    destination: (req, file, cb) => {
        const destinationPath = './Public/BlogImages';
        createDestinationDirectory(destinationPath, cb);
    },
    filename: (req, file, cb) => {
        const timestamp = Date.now();
        const random = Math.round(Math.random() * 1E9);
        cb(null, `BlogImg-${timestamp}-${random}${path.extname(file.originalname)}`);
    },
});

const uploadBlogImage = multer({
    storage: uploadBlogPic,
    limits: { fileSize: UPLOAD_FILE_SIZE_BYTES },
});

// Multer for multiple description images
const uploadBlogDescriptionImages = multer({
    storage: uploadBlogPic,
    limits: { fileSize: UPLOAD_FILE_SIZE_BYTES, files: 12 },
});

// Banner Image Multer
const uploadBannerPic = multer.diskStorage({
    destination: (req, file, cb) => {
        const destinationPath = './Public/BannerImages';
        createDestinationDirectory(destinationPath, cb);
    },
    filename: (req, file, cb) => {
        const timestamp = Date.now();
        const random = Math.round(Math.random() * 1E9);
        cb(null, `BannerImg-${timestamp}-${random}${path.extname(file.originalname)}`);
    },
});

const BANNER_IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.webp', '.gif'];
const uploadBannerImage = multer({
    storage: uploadBannerPic,
    limits: { fileSize: UPLOAD_FILE_SIZE_BYTES },
    fileFilter: (req, file, cb) => {
        const ext = path.extname(file.originalname || '').toLowerCase();
        if (BANNER_IMAGE_EXTS.includes(ext)) return cb(null, true);
        cb(new Error('Only jpg, png, webp, and gif images are allowed'));
    },
});

function acceptBannerImage(req, res, next) {
    uploadBannerImage.fields([
        { name: 'image', maxCount: 1 },
        { name: 'bannerImage', maxCount: 1 },
        { name: 'webImage', maxCount: 1 },
    ])(req, res, (err) => {
        if (!err) return next();
        if (err.code === 'LIMIT_FILE_SIZE') {
            return next(new ValidationError('Image must be 5MB or smaller'));
        }
        if (err.code === 'LIMIT_UNEXPECTED_FILE') {
            return next(new ValidationError(
                `Unexpected file field "${err.field}". Use "image" or "bannerImage", and "webImage" for the website.`
            ));
        }
        return next(new ValidationError(err.message || 'Invalid banner image upload'));
    });
}





//!----------------------------------------Auth Api's----------------------------------------------//

//Admin SignIn — public, no token needed
router.post('/adminSignIn', adminSignInRateLimit, asyncMiddleware(adminAuth.signIn))

//Zone Admin SignIn — public, no token needed
router.post('/zoneAdminSignIn', adminSignInRateLimit, asyncMiddleware(adminAuth.zoneAdminSignIn))

//Get All Reasons
router.get('/getAllReasons', asyncMiddleware(adminController.getAllReasons))
// Get All FAQs
router.get('/getAllFAQs', asyncMiddleware(adminController.getAllFAQs))
// Get All Cancellation Policies
router.get('/getCancellationPolicies', asyncMiddleware(adminController.getAllCancellationPoliciesController))
// Get All Blogs
router.get('/getAllBlogs', asyncMiddleware(adminController.getAllBlogs))
//Get Countries
router.get('/getCountries', asyncMiddleware(adminController.getCountries))
//Get Cities
router.get('/getCities', asyncMiddleware(adminController.getCities))
// Get Blog by ID
router.get('/getBlog/:blogId', asyncMiddleware(adminController.getBlogById))
// Get All Active Policies (cancellation, reschedule, no-show)
router.get('/getActivePolicies', asyncMiddleware(adminController.getActivePoliciesController))

// Auth + server-owned permission + zone scope on all routes below this line.
// Super admin (classifiedAsId = null, e.g. admin@gmail.com) → bypasses feature check, may filter by zoneId.
// Zone admin / employees → feature resolved from the route map (client featureid ignored).
// Missing mapping or missing role permission → deny. JWT zoneId is forced; a mismatched client zoneId is rejected.
router.use(validateAccessToken, checkPermission, enforceAdminZoneScope, requireRecordInZone)

// Revoke the authenticated Redis session before the client clears local state.
router.post('/signOut', asyncMiddleware(adminAuth.signOut))

// Support contact config
router.get('/getSupportContact', asyncMiddleware(adminController.getSupportContact))
router.patch('/updateSupportContact', asyncMiddleware(adminController.updateSupportContact))

// Platform operational hours (all shops — outer bounds)
router.get(
    '/platformOperationalHours',
    asyncMiddleware(adminController.getPlatformOperationalHours)
)
router.patch(
    '/platformOperationalHours',
    asyncMiddleware(adminController.updatePlatformOperationalHours)
)

router.get(
    '/runtimeSettings',
    asyncMiddleware(runtimeSettingsController.getRuntimeSettings)
)
router.get(
    '/runtimeSettings/stripe',
    asyncMiddleware(runtimeSettingsController.getStripeAccount)
);
router.get(
    '/runtimeSettings/whatsapp',
    asyncMiddleware(runtimeSettingsController.getWhatsAppStatus)
);
router.get(
    '/runtimeSettings/shopCapacityOverrides',
    asyncMiddleware(runtimeSettingsController.getShopCapacityOverrides)
)
router.put(
    '/runtimeSettings',
    asyncMiddleware(runtimeSettingsController.updateRuntimeSettings)
)
router.get(
    '/revenueRampPolicy/shops',
    asyncMiddleware(revenueRampController.getRevenueRampShops)
)
router.get(
    '/revenueRampPolicy',
    asyncMiddleware(revenueRampController.getRevenueRampPolicy)
)
router.put(
    '/revenueRampPolicy',
    asyncMiddleware(revenueRampController.updateRevenueRampPolicy)
)

const agentComplianceController = require('../controllers/Admin/agentComplianceController');

router.get(
    '/failAttemptInstructions',
    asyncMiddleware(agentComplianceController.listFailInstructionSets)
)
router.get(
    '/failAttemptInstructions/:setId',
    asyncMiddleware(agentComplianceController.getFailInstructionSet)
)
router.post(
    '/failAttemptInstructions/:setId/items',
    asyncMiddleware(agentComplianceController.createFailInstruction)
)
router.patch(
    '/failAttemptInstructions/items/:instructionId',
    asyncMiddleware(agentComplianceController.updateFailInstruction)
)
router.post(
    '/failAttemptInstructions/:setId/reorder',
    asyncMiddleware(agentComplianceController.reorderFailInstructions)
)
router.post(
    '/failAttemptInstructions/zone-set',
    asyncMiddleware(agentComplianceController.createZoneFailInstructionSet)
)
router.patch(
    '/failAttemptInstructions/:setId/active',
    asyncMiddleware(agentComplianceController.setFailInstructionSetActive)
)
router.get(
    '/failAttemptReasons',
    asyncMiddleware(agentComplianceController.listFailReasons)
)
router.post(
    '/failAttemptReasons',
    asyncMiddleware(agentComplianceController.createFailReason)
)
router.patch(
    '/failAttemptReasons/:reasonId',
    asyncMiddleware(agentComplianceController.updateFailReason)
)
router.get(
    '/compliance/geofence-overrides',
    asyncMiddleware(agentComplianceController.getGeofenceOverrideReport)
)
router.get(
    '/compliance/events',
    asyncMiddleware(agentComplianceController.listComplianceEvents)
)

router.get(
    '/bookings/:bookingId/assignableShops',
    asyncMiddleware(adminController.getBookingAssignableShops)
)
router.patch(
    '/bookings/:bookingId/assignShop',
    asyncMiddleware(adminController.assignBookingToShop)
)
//Star garment tags — queued for the shop's agent app, which prints on its LAN
router.post(
    '/bookings/:bookingId/print/tags',
    asyncMiddleware(shopPrinterController.printBookingTags)
)
router.get(
    '/bookings/:bookingId/print/jobs/:jobId',
    asyncMiddleware(shopPrinterController.getBookingPrintJob)
)

//Add vehicle
router.post('/addvehicle', uploadVehicleTypeImage.single('image'), asyncMiddleware(adminController.addVehicle))

//Add Countries
router.post('/addCountries', uploadFlagImg.single('flagImg'), asyncMiddleware(adminController.addCountries))

//Update Country
router.put('/updateCountry/:countryId', uploadFlagImg.single('flagImg'), asyncMiddleware(adminController.updateCountry))
//Delete Country (Soft Delete)
router.delete('/deleteCountry/:countryId', asyncMiddleware(adminController.deleteCountry))
//Add Cities
router.post('/addCities', asyncMiddleware(adminController.addCities))

//Get Cities by Country Id
router.get('/getCitiesByCountryId/:countryId', asyncMiddleware(adminController.getCitiesByCountryId))
//Update City
router.put('/updateCity/:cityId', asyncMiddleware(adminController.updateCity))
//Delete City (Soft Delete)
router.delete('/deleteCity/:cityId', asyncMiddleware(adminController.deleteCity))
//!---------------------------------------Zones-----------------------------------------//
//Add Zones
router.post('/addZone', asyncMiddleware(adminController.addZones))
//Add Zones by Postcodes
router.post('/addZoneByPostcodes', asyncMiddleware(adminController.addZonesByPostcodes))
//Validate if entered postcode belongs to London
router.post('/validateLondonPostcode', asyncMiddleware(adminController.validateLondonPostcode))
// Edit Zone by Postcodes (optionally send postcodes to regenerate polygon)
router.put('/editZoneByPostcodes/:zoneId', asyncMiddleware(adminController.editZoneByPostcodes))
// Get Zones
router.get('/getZones', asyncMiddleware(adminController.getZones))
// Get Zone By ID (optional columns query: ?columns=id,name,status)
router.get('/getZoneById/:zoneId', asyncMiddleware(adminController.getZoneById))
//Delete Zone
router.delete('/delete-zone', asyncMiddleware(adminController.deleteZone))
//Update Zone
router.patch('/updateZone/:zoneId', asyncMiddleware(adminController.updateZone))
router.get('/zones/:zoneId/catalog', asyncMiddleware(zoneCatalogController.getEffectiveCatalog))
router.post('/zones/:zoneId/catalog/overrides', asyncMiddleware(zoneCatalogController.upsertOverride))
router.post('/zones/:zoneId/catalog/overrides/reset', asyncMiddleware(zoneCatalogController.resetOverride))
router.post('/zones/:zoneId/catalog/overrides/copy', asyncMiddleware(zoneCatalogController.copyOverrides))
//!---------------------------------------Units-----------------------------------------//
//Get Units
router.get('/getUnitsDistanceAndCurrency', asyncMiddleware(adminController.getUnitsDistanceAndCurrency))
//Get All Units
router.get('/getAllUnits', asyncMiddleware(adminController.getAllUnits))
//!---------------------------------------Services,Categories,SubCategories-----------------------------------------//
//Create Service 
router.post("/AddServices", uploadServiceImage.single('serviceImg'), asyncMiddleware(adminController.AddServices))
//Edit Service
router.patch('/editServices/:serviceId', uploadServiceImage.single('serviceImg'), asyncMiddleware(adminController.editServices))
//Delete Service
router.delete('/deleteServices/:serviceId', asyncMiddleware(adminController.deleteServices))
//create categories 
router.post('/addCategory', uploadcategoryImage.single('CategoryImg'), asyncMiddleware(adminController.AddCategories))
//create SubCategories
router.post('/addSubCategories', asyncMiddleware(adminController.addSubCategories))
//get categories
router.get('/getcategories', asyncMiddleware(adminController.getCategories))
//Delete Categories
router.delete('/deleteCategories/:categoryId', asyncMiddleware(adminController.deleteCategories))
//Edit Categories
router.patch('/editCategories/:categoryId', uploadcategoryImage.single('CategoryImg'), asyncMiddleware(adminController.editCategories))
//get Services
router.get('/getServices', asyncMiddleware(adminController.getAllServices))
//Update Services Sort Order
router.patch('/updateServicesSortOrder', asyncMiddleware(adminController.updateServicesSortOrder))
//Update Categories Sort Order
router.patch('/updateCategoriesSortOrder', asyncMiddleware(adminController.updateCategoriesSortOrder))
//Update SubCategories Sort Order
router.patch('/updateSubCategoriesSortOrder', asyncMiddleware(adminController.updateSubCategoriesSortOrder))
//get SubCategories
router.get('/getSubcategories', asyncMiddleware(adminController.getSubcategories))
//Edit SubCategories
router.patch('/editSubCategories/:subCategoryId', asyncMiddleware(adminController.editSubCategories))
//Assign Service to Categories
router.post('/serviceCategoriesAssign', asyncMiddleware(adminController.serviceCategoriesAssign))
//Unassign Service From Categories
router.delete('/unassignServiceFromCategories/:serviceId', asyncMiddleware(adminController.unassignServiceFromCategories))
//Delete SubCategories
router.delete('/deleteSubCategories/:subCategoryId', asyncMiddleware(adminController.deleteSubCategories))

//!---------------------------------------Admin Dashboard-----------------------------------------//
router.get('/adminDashboard', asyncMiddleware(adminController.adminDashboard))

//!-------------------------Machinery-----------------------------------------------------------------------------//
router.post('/addMachines', asyncMiddleware(adminController.addMachines))

//!-------------------------Reason Management------------------------------------------------------------------//
//Create Reason
router.post('/createReason', asyncMiddleware(adminController.createReason))
//Get Reason By ID
router.get('/getReasonById/:reasonId', asyncMiddleware(adminController.getReasonById))
//Update Reason
router.patch('/updateReason/:reasonId', asyncMiddleware(adminController.updateReason))
//Delete Reason
router.delete('/deleteReason/:reasonId', asyncMiddleware(adminController.deleteReason))

//!-------------------------Account Deletion Reasons--------------------------------------------------------//
router.get('/getAccountDeletionReasons', asyncMiddleware(adminController.getAccountDeletionReasons))
router.post('/createAccountDeletionReason', asyncMiddleware(adminController.createAccountDeletionReason))
router.patch('/updateAccountDeletionReason/:id', asyncMiddleware(adminController.updateAccountDeletionReason))
router.delete('/deleteAccountDeletionReason/:id', asyncMiddleware(adminController.deleteAccountDeletionReason))

//!-------------------------Shop Review Reason Codes--------------------------------------------------------//
router.get('/getReviewReasonCodes', asyncMiddleware(shopReviewController.getReviewReasonCodes))
router.post('/createReviewReasonCode', asyncMiddleware(shopReviewController.createReviewReasonCode))
router.patch('/updateReviewReasonCode/:id', asyncMiddleware(shopReviewController.updateReviewReasonCode))
router.patch('/reorderReviewReasonCodes', asyncMiddleware(shopReviewController.reorderReviewReasonCodes))
router.delete('/deleteReviewReasonCode/:id', asyncMiddleware(shopReviewController.deleteReviewReasonCode))

//!-------------------------Shop Reviews (moderation inbox)-------------------------------------------------//
router.get('/shopReviews', asyncMiddleware(shopReviewController.listShopReviews))
router.get('/shopReviews/by-booking/:bookingId', asyncMiddleware(shopReviewController.getShopReviewByBooking))
router.get('/shopReviews/:id', asyncMiddleware(shopReviewController.getShopReviewById))
router.patch('/shopReviews/:id/hide', asyncMiddleware(shopReviewController.hideShopReview))
router.patch('/shopReviews/:id/unhide', asyncMiddleware(shopReviewController.unhideShopReview))

//!-------------------------Add-On Categories------------------------------------------------------------------//
router.post('/createAddOnCategory', asyncMiddleware(adminController.createAddOnCategory))
router.get('/getAllAddOnCategories', asyncMiddleware(adminController.getAllAddOnCategories))
router.get('/getAddOnCategoryById/:addOnCategoryId', asyncMiddleware(adminController.getAddOnCategoryById))
router.patch('/updateAddOnCategory/:addOnCategoryId', asyncMiddleware(adminController.updateAddOnCategory))
router.patch('/updateAddOnCategoriesSortOrder', asyncMiddleware(adminController.updateAddOnCategoriesSortOrder))
router.delete('/deleteAddOnCategory/:addOnCategoryId', asyncMiddleware(adminController.deleteAddOnCategory))

//!-------------------------Add-On Services------------------------------------------------------------------//
router.post('/createAddOnService', asyncMiddleware(adminController.createAddOnService))
router.get('/getAllAddOnServices', asyncMiddleware(adminController.getAllAddOnServices))
router.get('/getAddOnServiceById/:addOnServiceId', asyncMiddleware(adminController.getAddOnServiceById))
router.patch('/updateAddOnService/:addOnServiceId', asyncMiddleware(adminController.updateAddOnService))
router.patch('/updateAddOnServicesSortOrder', asyncMiddleware(adminController.updateAddOnServicesSortOrder))
router.delete('/deleteAddOnService/:addOnServiceId', asyncMiddleware(adminController.deleteAddOnService))

//!-------------------------Repair Catalog (dedicated garments + options; NOT wash add-ons)-----------------//
router.get('/getRepairGarments', asyncMiddleware(adminController.getRepairGarments))
router.post('/createRepairGarment', asyncMiddleware(adminController.createRepairGarment))
router.patch('/updateRepairGarment/:repairGarmentId', asyncMiddleware(adminController.updateRepairGarment))
router.delete('/deleteRepairGarment/:repairGarmentId', asyncMiddleware(adminController.deleteRepairGarment))
router.get('/getRepairOptions', asyncMiddleware(adminController.getRepairOptions))
router.post('/createRepairOption', asyncMiddleware(adminController.createRepairOption))
router.patch('/updateRepairOption/:repairOptionId', asyncMiddleware(adminController.updateRepairOption))
router.delete('/deleteRepairOption/:repairOptionId', asyncMiddleware(adminController.deleteRepairOption))
router.post('/seedRepairCatalog', asyncMiddleware(adminController.seedRepairCatalog))

//!-------------------------Account Preferences------------------------------------------------------------------//
//Add Preference Types
router.post('/createPreferenceType', asyncMiddleware(adminController.createPreferenceType))
//Get Preference Types
router.get('/getPreferenceTypes', asyncMiddleware(adminController.getPreferenceTypes))
//Edit Preference Type
router.patch('/editPreferenceType/:preferenceTypeId', asyncMiddleware(adminController.editPreferenceType))
//Delete Preference Type
router.delete('/deletePreferenceType/:preferenceTypeId', asyncMiddleware(adminController.deletePreferenceTypeController))
//Add Preference Values
router.post('/addPreferenceValues', asyncMiddleware(adminController.addPreferenceValues))
//Edit Preference Values
router.patch('/editPreferenceValues/:preferenceValueId', asyncMiddleware(adminController.editPreferenceValuesController))
//Delete Preference Values
router.delete('/deletePreferenceValues/:preferenceValueId', asyncMiddleware(adminController.deletePreferenceValuesController))
//Add Service With Preferences
router.post('/addServiceWithPreferences', asyncMiddleware(adminController.addServiceWithPreferences))
//Get Preferences && Services Data 
router.get("/servicesAndPreferencesData/:serviceId", asyncMiddleware(adminController.servicesAndPreferencesData))
//unAttach Service From Preferences
router.delete('/unAssignServiceFromPreferences/:serviceId', asyncMiddleware(adminController.unAssignServiceFromPreferences))
//!----------------------------On Hold Options------------------------------------------------------------------//
//On Hold Options Add
router.post('/onHoldOptions', asyncMiddleware(adminController.onHoldOptions))
//On Hold Customer Option
router.post('/customerOnHoldOptions', asyncMiddleware(adminController.customerOnHoldOptions))
//Get Customer On Hold Options
router.get('/getOnHoldCustomerOptions', asyncMiddleware(adminController.getOnHoldCustomerOptions))
//Get on  Hold Options
router.get('/getOnHoldOptions', asyncMiddleware(adminController.getOnHoldOptions))
//Get All On Hold Bookings
router.get('/getOnHoldBookings', asyncMiddleware(adminController.getOnHoldBookings))
router.patch('/onHoldLine/:onHoldId', asyncMiddleware(adminController.setOnHoldLine))
// Office: what can go on hold, put more items on hold, take an item off hold
router.get('/onHoldCandidates/:bookingId', asyncMiddleware(adminController.onHoldCandidates))
// The booking id is only readable after the upload is parsed, so the zone check runs again.
router.post('/onHoldAdd', uploadAdminOnHoldImages.fields([{ name: 'onHoldImg', maxCount: 20 }]), requireRecordInZone, asyncMiddleware(adminController.addOnHoldItems))
router.post('/onHoldWithdraw', asyncMiddleware(adminController.withdrawOnHold))
//!-------------------------------Customer Management---------------------------------//
//Get All Customers
router.get('/getAllCustomers', asyncMiddleware(adminController.getAllCustomers))
//Get Customers Count
router.get('/customerCount', asyncMiddleware(adminController.customerCount))
//Get Sepecific customer Details 
router.get('/specificCustomerDetails/:customerId', asyncMiddleware(adminController.specificCustomerDetails))
//Update Customer
router.patch('/updateCustomer/:customerId', asyncMiddleware(adminController.updateCustomer))
// Add / register a customer (admin or staff with create)
router.post('/addCustomer', asyncMiddleware(adminController.addCustomer))
//Delete Customer
router.delete('/deleteCustomer/:customerId', asyncMiddleware(adminController.deleteCustomer))
//!-----------------------------Driver Management------------------------------//
//Drivers Count Api
router.get('/countTotalDrivers', asyncMiddleware(adminController.countTotalDrivers))
//All Driver Detail api
router.get('/allDriverMiniDetails', asyncMiddleware(adminController.allDriverMiniDetails))
//Driver Status Change
router.patch('/driverStatusChange/:driverId', asyncMiddleware(adminController.driverStatusChange))
//Specific Drive Details
router.get('/specificdriverDetail/:driverId', asyncMiddleware(adminController.specificdriverDetail))
//Update Driver
//What a shop driver / manager may do in the shop app (role limit + switches)
router.get('/driverCapabilities/:driverId', asyncMiddleware(adminController.getDriverCapabilities))
router.put('/driverCapabilities/:driverId', asyncMiddleware(adminController.putDriverCapabilities))
router.patch('/updateDriver/:driverId', uploadDriverProfile.single('profileImg'), asyncMiddleware(adminController.updateDriver))
//Delete Driver
router.delete('/deleteDriver/:driverId', asyncMiddleware(adminController.deleteDriver))
//Add Driver by Laundry Shop ID
router.post('/addDriverByLaundryShop', uploadDriverProfile.single('profileImg'), asyncMiddleware(adminController.addDriverByLaundryShop))

//!-----------------------------Order Management------------------------------//
//Live tracking of drivers on pickup / delivery (read-only; the panel gets no Firebase access)
const liveTrackingAdminController = require('../controllers/Admin/liveTrackingAdminController')
router.get('/live-tracking', asyncMiddleware(liveTrackingAdminController.listLiveTracking))
router.get('/live-tracking/:bookingId', asyncMiddleware(liveTrackingAdminController.getLiveTracking))
//Get Order Count
router.get('/ordersCount', asyncMiddleware(adminController.ordersCount))
//Get All Order Details
router.get('/allOrderDetails', asyncMiddleware(adminController.allOrderDetails))
//Get All Pending Orders
router.get('/pendingOrders', asyncMiddleware(adminController.pendingOrders))
//Get All Cancel Orders
router.get('/allCancelOrders', asyncMiddleware(adminController.allCancelOrders))
//Get All Completed Orders
router.get('/completeOrders', asyncMiddleware(adminController.completeOrders))
//Get Single Order for Editing
router.get('/getOrderForEdit/:orderId', asyncMiddleware(adminController.getOrderForEdit))
// Pause / resume / cancel recurring frequency for an order's plan
router.post(
    '/orders/:orderId/recurringPlan',
    asyncMiddleware(adminController.updateOrderRecurringPlan)
)
router.get(
    '/customers/:customerId/recurringPlans',
    asyncMiddleware(adminController.listCustomerRecurringPlansAdmin)
)
router.post(
    '/customers/:customerId/recurringPlans/:planId',
    asyncMiddleware(adminController.updateCustomerRecurringPlanAdmin)
)
// Recurring series: change / remove the tip, and every order of the series
router.post(
    '/customers/:customerId/recurringPlans/:planId/tip',
    asyncMiddleware(require('../controllers/recurringTipController').adminSetTipForPlan)
)
router.post(
    '/orders/:orderId/recurringPlan/tip',
    asyncMiddleware(require('../controllers/recurringTipController').adminSetTipForOrder)
)
// On hold: reminder status, remind the customer by hand, per-shop automatic switch
router.get(
    '/orders/:orderId/on-hold/reminder',
    asyncMiddleware(require('../controllers/onHoldReminderController').adminState)
)
router.post(
    '/orders/:orderId/on-hold/remind',
    asyncMiddleware(require('../controllers/onHoldReminderController').adminRemind)
)
router.get(
    '/shops/business/:businessId/on-hold-reminder',
    asyncMiddleware(require('../controllers/onHoldReminderController').adminShopSetting)
)
router.put(
    '/shops/business/:businessId/on-hold-reminder',
    asyncMiddleware(require('../controllers/onHoldReminderController').adminSetShopSetting)
)
router.get(
    '/orders/:orderId/recurringSeries',
    asyncMiddleware(require('../controllers/recurringTipController').adminSeriesForOrder)
)
router.get(
    '/bookings/:bookingId/refund-preview',
    validateAccessToken,
    asyncMiddleware(adminRefundController.getRefundPreview)
)
router.get(
    '/bookings/:bookingId/refunds',
    validateAccessToken,
    asyncMiddleware(adminRefundController.listRefunds)
)
router.post(
    '/bookings/:bookingId/refund',
    validateAccessToken,
    asyncMiddleware(adminRefundController.issueRefund)
)
router.post(
    '/bookings/:bookingId/refund-retries/:retryId/retry',
    validateAccessToken,
    asyncMiddleware(adminRefundController.retryAutomaticRefund)
)
router.post(
    '/bookings/:bookingId/refund-retries/:retryId/cancel',
    validateAccessToken,
    asyncMiddleware(adminRefundController.cancelAutomaticRefund)
)
// Orders cancelled after missed pickups that kept the customer's money (before the automatic
// refund existed): list, then refund one at a time. Order management permission (like refunds),
// zone scope from router.use above.
router.get(
    '/missedPickupRefunds',
    asyncMiddleware(require('../controllers/Admin/missedPickupRefundController').list)
)
router.post(
    '/missedPickupRefunds/:bookingId/settle',
    asyncMiddleware(require('../controllers/Admin/missedPickupRefundController').settle)
)
//Invoice creation detail (reuse agent logic) for admin panel
router.get(
    '/invoiceCreation/:bookingId',
    markPlatformAdminRequest,
    asyncMiddleware(agentController.invoiceCreation)
)
//Get service details with selected booking services
router.get('/serviceDetailWithBookingSelection/:bookingId', asyncMiddleware(adminController.getServiceDetailWithBookingSelection))
//Edit Order
router.patch('/editOrder/:orderId', asyncMiddleware(adminController.editOrder))
//Delete Order (Soft Delete)
router.delete('/deleteOrder/:orderId', asyncMiddleware(adminController.deleteOrder))
//Admin update invoice services for an order
router.post('/updateInvoice', asyncMiddleware(adminController.updateInvoice))
//For Order Items Sheet
router.get(
    "/orderItemsSheet", asyncMiddleware(agentController.customerServices)
);
//For Print Label Tags Data (order quantity × unitCount per line)
router.get(
    "/printLabelData/:bookingId", asyncMiddleware(agentController.printLabelData)
);

//!-----------------------------Service Management------------------------------//
//Get Services with CategOries && SubCategoriesCounts
router.get('/getAdminServicesWithCategories', asyncMiddleware(adminController.getAdminServicesWithCategories))
//Add Service Types
router.post('/addServiceTypes', uploadcategoryImage.single('CategoryImg'), asyncMiddleware(adminController.addServiceTypes))
//Get SubCategories&&Items
router.get('/getSubCategories/:categoryId', asyncMiddleware(adminController.getSubCategories))
//Add Service Items
router.post('/addServiceItems', asyncMiddleware(adminController.addServiceItems))
//Get Services and Categories for Order Edit
router.get('/getServicesAndCategoriesForOrderEdit', asyncMiddleware(adminController.getServicesAndCategoriesForOrderEdit))

//!--------------------------------------------Agent Add,roles,classifiedAs------------------------------------------//
//Add Roles
router.post('/AddLaundryRoles', asyncMiddleware(adminController.addRole))
//Update Roles
router.put('/updateRoles', asyncMiddleware(adminController.updateRoles))
//Get Roles
router.get('/getAllRoles', asyncMiddleware(adminController.getAllRoles))
//Add ClassifiedAs 
router.post('/addClassifiedAs', asyncMiddleware(adminController.addClassifiedAs))
//Get ClassifiedAs
router.get('/getClassifiedAs', asyncMiddleware(adminController.getClassifiedAs))
//Add Features
router.post('/addfeatures', asyncMiddleware(adminController.addfeatures))
//Get Features
router.get('/getFeatures', asyncMiddleware(adminController.getFeatures))
//Delete Feature
router.delete('/deleteFeature/:featureId', asyncMiddleware(adminController.deleteFeature))



//!-----------------------------Employee Management------------------------------//
//Get All Employess Of Admin
router.get('/getAdminEmployess', asyncMiddleware(adminController.getAdminEmployess))
//Add Employee
router.post('/adinEmployeeAdd', asyncMiddleware(adminController.addEmployee))
//Update Employee
router.patch('/updateEmployee', asyncMiddleware(adminController.updateEmployee))
//update Employee Status
router.patch('/updateEmployeeStatus', asyncMiddleware(adminController.changeEmployeeStatus))
//Get Specific Admin Employee
router.get('/getAdminEmployeeDetail/:employeeId', asyncMiddleware(adminController.getAdminEmployeeDetail))
//Update Admin Employee
router.patch('/updateAdminEmployee', asyncMiddleware(adminController.updateAdminEmployee))
//Delete Admin Employee (Soft Delete)
router.delete('/deleteAdminEmployee/:employeeId', asyncMiddleware(adminController.deleteAdminEmployee))
//Add Agent Employee
router.post('/addAgentEmployee', asyncMiddleware(adminController.addAgentEmployee))
//Update Agent Employee
router.patch('/updateAgentEmployee', asyncMiddleware(adminController.updateAgentEmployee))
//Update Agent Employee Status
router.patch('/updateAgentEmployeeStatus', asyncMiddleware(adminController.changeAgentEmployeeStatus))
//Get All Agent Employees
router.get('/getAllAgentEmployees/:agentId', asyncMiddleware(adminController.getAllAgentEmployees))
//Delete Agent Employee (Soft Delete)
router.delete('/deleteAgentEmployee/:employeeId', asyncMiddleware(adminController.deleteAgentEmployee))

//Agent approval (self-registered agents)
router.get('/pendingAgents', asyncMiddleware(adminController.getPendingAgents))
router.get('/rejectedAgents', asyncMiddleware(adminController.getRejectedAgents))
router.patch('/agents/:agentId/approval', asyncMiddleware(adminController.updateAgentApproval))
router.get('/agents/:agentId/registration', asyncMiddleware(adminController.getAgentRegistration))
router.get('/agents/:agentId/visits', asyncMiddleware(adminController.getShopVisits))
router.post('/agents/:agentId/visits', asyncMiddleware(adminController.createShopVisit))
router.get('/agents/:agentId/visits/:visitId', asyncMiddleware(adminController.getShopVisit))

//Register Agent (Admin Side)
router.post('/registerAgent', uploadcategoryImage.single('profileImg'), asyncMiddleware(adminController.registerAgent))

//Add Business Information to Agent
router.post('/addAgentBusinessInfo/:userId', asyncMiddleware(adminController.addAgentBusinessInfo))

//Add Services to Agent
router.post('/addAgentServices/:userId', asyncMiddleware(adminController.addAgentServices))

//Update Agent Working Hours
router.patch('/updateAgentWorkingHours/:userId', asyncMiddleware(adminController.updateAgentWorkingHours))

//Get Agent Complete Information
router.get('/getAgentCompleteInfo/:userId', asyncMiddleware(adminController.getAgentCompleteInfo))

//Add Agent Address
router.post('/addAgentAddress/:userId', asyncMiddleware(adminController.addAgentAddress))

//Edit Agent Address
router.patch('/editAgentAddress/:userId', asyncMiddleware(adminController.editAgentAddress))

//Get Agent Address
router.get('/getAgentAddress/:userId', asyncMiddleware(adminController.getAgentAddress))

//Get Shop Address with Business Info
router.get('/getShopAddress/:userId', asyncMiddleware(adminController.getShopAddress))

//Shop business information (machine catalog + the shop's services) for any shop.
//shopManagement read permission and zone scope come from router.use above.
router.get('/agents/:agentId/business-information', asyncMiddleware(shopBusinessInformationController.getShopBusinessInformation))

//!-----------------------------------Invoice payment failures (card auto-charge)---------//
router.get(
    '/payment-failures',
    asyncMiddleware(invoicePaymentFailureController.listPaymentFailures)
)
router.patch(
    '/payment-failures/:bookingId/resolve',
    asyncMiddleware(invoicePaymentFailureController.resolvePaymentFailure)
)
// Change how an order's outstanding balance is collected (card <-> cash) with a reason.
router.patch(
    '/bookings/:bookingId/payment-method',
    asyncMiddleware(invoicePaymentFailureController.changePaymentMethod)
)

//!-----------------------------------Action required (admin attention feed)---------//
router.get(
    '/action-required-orders',
    validateAccessToken,
    asyncMiddleware(actionRequiredOrdersController.listActionRequired)
)

//!-----------------------------------Agent Settlement------------------------------------//
router.get(
    '/agents/cash-due',
    asyncMiddleware(agentSettlementController.listAgentsWithCashDue)
)
router.get(
    '/agents/remittances/pending',
    asyncMiddleware(agentSettlementController.listPendingRemittances)
)
router.patch(
    '/agents/remittances/:remittanceId/confirm',
    asyncMiddleware(agentSettlementController.confirmCashRemittance)
)
router.patch(
    '/agents/remittances/:remittanceId/reject',
    asyncMiddleware(agentSettlementController.rejectCashRemittance)
)
router.get(
    '/agents/withdrawals/pending',
    asyncMiddleware(agentSettlementController.listPendingWithdrawals)
)
router.patch(
    '/agents/withdrawals/:withdrawalId/approve',
    asyncMiddleware(agentSettlementController.approveWithdrawal)
)
router.patch(
    '/agents/withdrawals/:withdrawalId/reject',
    asyncMiddleware(agentSettlementController.rejectWithdrawal)
)
router.get(
    '/agents/:agentId/settlement',
    asyncMiddleware(agentSettlementController.getAgentSettlement)
)
router.get(
    '/agents/:agentId/settlement-detail',
    asyncMiddleware(agentSettlementController.getAgentSettlementDetail)
)
router.post(
    '/agents/:agentId/cash-settlement',
    asyncMiddleware(agentSettlementController.recordCashSettlement)
)
router.post(
    '/agents/:agentId/settlement-adjustment',
    asyncMiddleware(agentSettlementController.recordSettlementAdjustment)
)
router.post(
    '/agents/:agentId/payout',
    asyncMiddleware(agentSettlementController.recordAgentPayout)
)
router.post(
    '/agents/wallet-sync',
    asyncMiddleware(agentSettlementController.syncAgentWalletsFromBookings)
)

//!-----------------------------------Shop Management------------------------------------>>>>
//Shops Data Counts
router.get('/getShopInformation', asyncMiddleware(adminController.getShopInformation))
//Get Shops Data
router.get('/getShopsData', asyncMiddleware(adminController.shopsData))
//Single Shop Data
router.get('/singleShopData/:Id', asyncMiddleware(adminController.singleShopData))
// Update shop profile + settings from the admin shop-detail Settings tab.
router.patch('/updateLaundryShop/:id', asyncMiddleware(adminController.updateLaundryShop))
router.get(
    '/singleShopData/:shopId/revenue',
    asyncMiddleware(shopRevenueController.getShopRevenue)
)
// What admin earned per shop / per order (commission + service fee + kept minimum).
const adminEarningsController = require('../controllers/Admin/adminEarningsController');
router.get('/adminEarnings', asyncMiddleware(adminEarningsController.listAdminEarningsByShop))
router.get(
    '/singleShopData/:shopId/adminEarnings',
    asyncMiddleware(adminEarningsController.getAdminEarningsForShop)
)
router.get(
    '/singleShopData/:shopId/customers',
    asyncMiddleware(shopCustomersController.getShopCustomers)
)
router.post(
    '/customerShopExclusions',
    asyncMiddleware(shopCustomersController.excludeCustomerFromShop)
)
router.delete(
    '/customerShopExclusions',
    asyncMiddleware(shopCustomersController.includeCustomerForShop)
)
router.get(
    '/customers/:customerId/shop-exclusions',
    asyncMiddleware(shopCustomersController.listCustomerExclusions)
)
router.get(
    '/customers/:customerId/assignableShops',
    asyncMiddleware(shopCustomersController.getCustomerAssignableShops)
)
router.post(
    '/customers/:customerId/shop-assignment',
    asyncMiddleware(shopCustomersController.assignCustomerShop)
)
router.delete(
    '/customers/:customerId/shop-assignment',
    asyncMiddleware(shopCustomersController.clearCustomerShopAssignment)
)
router.get(
    '/customers/:customerId/routing-events',
    asyncMiddleware(shopCustomersController.listCustomerRoutingEvents)
)
router.get(
    '/singleShopData/:shopId/routing-events',
    asyncMiddleware(shopCustomersController.listShopRoutingEvents)
)
router.get(
    '/shops/:shopId/settlement',
    asyncMiddleware(agentSettlementController.getShopSettlement)
)
router.get(
    '/shops/:shopId/settlement-detail',
    asyncMiddleware(agentSettlementController.getShopSettlementDetail)
)
router.post(
    '/shops/:shopId/cash-settlement',
    asyncMiddleware(agentSettlementController.recordShopCashSettlement)
)
router.post(
    '/shops/:shopId/settlement-adjustment',
    asyncMiddleware(agentSettlementController.recordShopSettlementAdjustment)
)
router.post(
    '/shops/:shopId/payout',
    asyncMiddleware(agentSettlementController.recordShopPayout)
)
router.get(
    '/shops/:shopId/payout-account',
    asyncMiddleware(agentSettlementController.getShopPayoutAccount)
)
// Read-only: the bank the shop added in Stripe onboarding (name, sort code, last 4).
router.get(
    '/shops/:shopId/payout-account/bank',
    asyncMiddleware(agentSettlementController.getShopPayoutBank)
)
router.post(
    '/shops/:shopId/payout-account/ensure',
    asyncMiddleware(agentSettlementController.ensureShopPayoutAccount)
)
router.post(
    '/shops/:shopId/payout-account/onboarding-link',
    asyncMiddleware(agentSettlementController.createShopPayoutOnboardingLink)
)
//Delete Shop (Soft Delete)
router.delete('/deleteShop/:shopId', asyncMiddleware(adminController.deleteShop))
//Get Shop Employees 
router.get('/getShopEmployees/:bussinessId', asyncMiddleware(adminController.getShopEmployees))
//Get All Employees with Shop Information
router.get('/getAllEmployeesWithShopInfo', asyncMiddleware(adminController.getAllEmployeesWithShopInfo))
//A driver's hours, trip by trip; PATCH corrects a trip's times
const driverHoursController = require('../controllers/Admin/driverHours');
router.get('/driverHours/:driverId', asyncMiddleware(driverHoursController.getHours))
router.patch('/driverHours/:driverId/trips/:tripId', asyncMiddleware(driverHoursController.correctTrip))
router.post('/driverHours/:driverId/shifts', asyncMiddleware(driverHoursController.saveShift))
router.patch('/driverHours/:driverId/shifts/:shiftId', asyncMiddleware(driverHoursController.saveShift))
router.delete('/driverHours/:driverId/shifts/:shiftId', asyncMiddleware(driverHoursController.removeShift))
router.patch('/driverHours/:driverId/shift', asyncMiddleware(driverHoursController.controlShift))
//One shop employee: full page (jobs, history, attempts, tickets)
router.get('/shopEmployees/:employeeId/overview', asyncMiddleware(shopCustomersController.getShopEmployeeOverview))
//Shop routing restrictions (preferred head-start / marketplace hold)
router.get('/shopAssignmentPolicy/:shopUserId', asyncMiddleware(adminController.getShopAssignmentPolicy))
router.patch('/shopAssignmentPolicy/:shopUserId', asyncMiddleware(adminController.updateShopAssignmentPolicy))
// Shop live ops board (agent Today/Tomorrow/Pickup/Drop/Slots mirror for support)
const shopLiveOpsController = require('../controllers/Admin/shopLiveOpsController')
router.get('/shopLiveOps/:shopUserId', asyncMiddleware(shopLiveOpsController.getShopLiveOps))
//Shop Star printer (shopId = shop owner users.id)
router.get('/shops/:shopId/printer', asyncMiddleware(shopPrinterController.getShopPrinter))
router.put('/shops/:shopId/printer', asyncMiddleware(shopPrinterController.putShopPrinter))
router.post('/shops/:shopId/printer/test', asyncMiddleware(shopPrinterController.testShopPrinter))
router.get('/shops/:shopId/printer/jobs/:jobId', asyncMiddleware(shopPrinterController.getShopPrintJob))


//!-----------------------------------Cancellation Policy Management------------------------------------>>>>
// Add Cancellation Policy
router.post('/addCancellationPolicy', asyncMiddleware(adminController.createCancellationPolicyController))
// Get Cancellation Policy by ID
router.get('/getCancellationPolicy/:id', asyncMiddleware(adminController.getCancellationPolicyByIdController))
// Update Cancellation Policy
router.put('/updateCancellationPolicy/:id', asyncMiddleware(adminController.updateCancellationPolicyController))
// Delete Cancellation Policy
router.delete('/deleteCancellationPolicy/:id', asyncMiddleware(adminController.deleteCancellationPolicyController))
// Set Default Cancellation Policy
router.patch('/setDefaultCancellationPolicy/:id', asyncMiddleware(adminController.setDefaultCancellationPolicyController))
// Toggle Cancellation Policy Status
router.patch('/toggleCancellationPolicyStatus/:id', asyncMiddleware(adminController.toggleCancellationPolicyStatusController))
// Get Cancellation Policy Statistics
router.get('/getCancellationPolicyStatistics', asyncMiddleware(adminController.getCancellationPolicyStatisticsController))
// Get Active Cancellation Policy
router.get('/getActiveCancellationPolicy', asyncMiddleware(adminController.getActiveCancellationPolicyController))

//!-----------------------------------No-Show Policy Management------------------------------------>>>>
// Add No-Show Policy
router.post('/addNoShowPolicy', asyncMiddleware(adminController.createNoShowPolicyController))
// Get All No-Show Policies
router.get('/getNoShowPolicies', asyncMiddleware(adminController.getAllNoShowPoliciesController))
// Get No-Show Policy by ID
router.get('/getNoShowPolicy/:id', asyncMiddleware(adminController.getNoShowPolicyByIdController))
// Update No-Show Policy
router.put('/updateNoShowPolicy/:id', asyncMiddleware(adminController.updateNoShowPolicyController))
// Delete No-Show Policy
router.delete('/deleteNoShowPolicy/:id', asyncMiddleware(adminController.deleteNoShowPolicyController))
// Set Default No-Show Policy
router.patch('/setDefaultNoShowPolicy/:id', asyncMiddleware(adminController.setDefaultNoShowPolicyController))
// Toggle No-Show Policy Status
router.patch('/toggleNoShowPolicyStatus/:id', asyncMiddleware(adminController.toggleNoShowPolicyStatusController))
// Get Active No-Show Policy
router.get('/getActiveNoShowPolicy', asyncMiddleware(adminController.getActiveNoShowPolicyController))
// Get No-Show Policy Statistics
router.get('/getNoShowPolicyStatistics', asyncMiddleware(adminController.getNoShowPolicyStatisticsController))


//!-----------------------------------Reschedule Policy Management------------------------------------>>>>
// Add Reschedule Policy
router.post('/addReschedulePolicy', asyncMiddleware(adminController.createReschedulePolicyController))
// Get All Reschedule Policies
router.get('/getReschedulePolicies', asyncMiddleware(adminController.getAllReschedulePoliciesController))
// Get Reschedule Policy by ID
router.get('/getReschedulePolicy/:id', asyncMiddleware(adminController.getReschedulePolicyByIdController))
// Update Reschedule Policy
router.put('/updateReschedulePolicy/:id', asyncMiddleware(adminController.updateReschedulePolicyController))
// Delete Reschedule Policy
router.delete('/deleteReschedulePolicy/:id', asyncMiddleware(adminController.deleteReschedulePolicyController))
// Set Default Reschedule Policy
router.patch('/setDefaultReschedulePolicy/:id', asyncMiddleware(adminController.setDefaultReschedulePolicyController))
// Toggle Reschedule Policy Status
router.patch('/toggleReschedulePolicyStatus/:id', asyncMiddleware(adminController.toggleReschedulePolicyStatusController))
// Get Active Reschedule Policy
router.get('/getActiveReschedulePolicy', asyncMiddleware(adminController.getActiveReschedulePolicyController))
// Get Reschedule Policy Statistics
router.get('/getReschedulePolicyStatistics', asyncMiddleware(adminController.getReschedulePolicyStatisticsController))



//!-----------------------------------FAQ Management------------------------------------>>>>
// Create FAQ
router.post('/createFAQ', asyncMiddleware(adminController.createFAQ))

// Get FAQ by ID
router.get('/getFAQ/:faqId', asyncMiddleware(adminController.getFAQById))
// Update FAQ
router.put('/updateFAQ/:faqId', asyncMiddleware(adminController.updateFAQ))
// Delete FAQ
router.delete('/deleteFAQ/:faqId', asyncMiddleware(adminController.deleteFAQ))
// Toggle FAQ Status
router.patch('/toggleFAQStatus/:faqId', asyncMiddleware(adminController.toggleFAQStatus))


//!-----------------------------------Blog Management------------------------------------>>>>
// Create Blog
router.post('/createBlog', uploadBlogImage.fields([
    { name: 'image', maxCount: 1 },
    { name: 'descriptionImages', maxCount: 10 }
]), asyncMiddleware(adminController.createBlog))


// Update Blog
router.put('/updateBlog/:blogId', uploadBlogImage.fields([
    { name: 'image', maxCount: 1 },
    { name: 'descriptionImages', maxCount: 10 }
]), asyncMiddleware(adminController.updateBlog))
// Delete Blog
router.delete('/deleteBlog/:blogId', asyncMiddleware(adminController.deleteBlog))
// Toggle Blog Status
router.patch('/toggleBlogStatus/:blogId', asyncMiddleware(adminController.toggleBlogStatus))



//!-----------------------------------Order Status------------------------------------>>>>
// Get All Order Statuses
router.get('/allOrderStatuses', asyncMiddleware(adminController.getAllOrderStatuses))

//!-----------------------------------Block / Unblock Users------------------------------------>>>>
// Block a user (customer, driver, agent, agent_employee, admin_employee)
router.patch('/block-user', asyncMiddleware(adminController.blockUser))
// Unblock a user
router.patch('/unblock-user', asyncMiddleware(adminController.unblockUser))
// Get block status
router.get('/user-block-status/:userId', asyncMiddleware(adminController.getUserBlockStatus))


//!-----------------------------------Reports------------------------------------>>>>
// 1. Top Services Report
router.get('/reports/top-services', asyncMiddleware(reportsController.getTopServicesReport))
// 2. Hourly Report
router.get('/reports/hourly', asyncMiddleware(reportsController.getHourlyReport))
// 3. On Hold Report
router.get('/reports/on-hold', asyncMiddleware(reportsController.getOnHoldReport))
// 4. Service Demand Report
router.get('/reports/service-demand', asyncMiddleware(reportsController.getServiceDemandReport))
// 5. Top Performing Shops
router.get('/reports/top-shops', asyncMiddleware(reportsController.getTopShopsReport))
// 6. Daily Earning Report
router.get('/reports/daily-earnings', asyncMiddleware(reportsController.getDailyEarningReport))
// 7. Daily Earning Report by Zone
router.get('/reports/daily-earnings/zone', asyncMiddleware(reportsController.getDailyEarningByZoneReport))
// 8. Daily Earning Report by Shop
router.get('/reports/daily-earnings/shop', asyncMiddleware(reportsController.getDailyEarningByShopReport))
// 9. Shop Ratings Performance
router.get('/reports/shop-ratings', asyncMiddleware(reportsController.getShopRatingsReport))
// 10. Review Reason Insights
router.get('/reports/review-reason-insights', asyncMiddleware(reportsController.getReviewReasonInsights))
// 11. Reason × Shop breakdown
router.get('/reports/review-reason-shops', asyncMiddleware(reportsController.getReasonShopBreakdown))
// 12. Payments mix + failures
router.get('/reports/payments', asyncMiddleware(reportsController.getPaymentsReport))
// 13. Cancellations & no-shows
router.get('/reports/cancellations', asyncMiddleware(reportsController.getCancellationsReport))
// 14. Customers — new vs repeat / top spend
router.get('/reports/customers', asyncMiddleware(reportsController.getCustomersReport))
// 15. Driver collection / delivery
router.get('/reports/drivers', asyncMiddleware(reportsController.getDriversReport))
// 15b. Driver hours on collections and deliveries
router.get('/reports/driver-hours', asyncMiddleware(reportsController.getDriverHoursReport))
// 16. Overdue pickup / delivery (current SLA snapshot)
router.get('/reports/overdue', asyncMiddleware(reportsController.getOverdueReport))
// 17. Promotions — spend per promotion (discount + cashback), ranked
router.get('/reports/promotions', asyncMiddleware(reportsController.getPromotionsReport))
// 18. Campaigns — spend and budget per campaign
router.get('/reports/campaigns', asyncMiddleware(reportsController.getCampaignsReport))

//!-----------------------------------Notify / Call Logs (Twilio + push)------------------------------------>>>>
router.get('/notify-logs', asyncMiddleware(notifyLogsController.getNotifyLogs))

//!-----------------------------------Admin Push Notifications (broadcast / targeted)------------------------------------>>>>
router.get(
  '/notifications/recipients/search',
  asyncMiddleware(adminPushNotificationController.searchRecipients)
)
router.post(
  '/notifications/preview',
  asyncMiddleware(adminPushNotificationController.previewAudience)
)
router.post(
  '/notifications/send',
  asyncMiddleware(adminPushNotificationController.sendNotification)
)

//!-----------------------------------App updates (store releases + update notice)------------------------------------>>>>
// Under /notifications so the "Send notifications" permission covers them.
router.get('/notifications/app-updates', asyncMiddleware(appReleaseController.list))
router.put('/notifications/app-updates/:app/:platform', asyncMiddleware(appReleaseController.update))
router.post('/notifications/app-updates/:app/:platform/notify', asyncMiddleware(appReleaseController.notify))

//!-----------------------------------Admin Alert Preferences (automated ops notifications)------------------------------------>>>>
router.get(
  '/notification-preferences/catalog',
  validateAccessToken,
  asyncMiddleware(adminAlertPreferencesController.getCatalog)
)
router.get(
  '/notification-preferences',
  validateAccessToken,
  asyncMiddleware(adminAlertPreferencesController.getPreferences)
)
router.patch(
  '/notification-preferences',
  validateAccessToken,
  asyncMiddleware(adminAlertPreferencesController.updatePreferences)
)
router.post(
  '/notification-preferences/demo',
  validateAccessToken,
  asyncMiddleware(adminAlertPreferencesController.sendDemo)
)
// The bell: every panel user has their own alerts, so these sit under the paths open to all staff.
router.get(
  '/notification-preferences/alerts',
  validateAccessToken,
  asyncMiddleware(adminAlertPreferencesController.listAlerts)
)
router.post(
  '/notification-preferences/alerts/read',
  validateAccessToken,
  asyncMiddleware(adminAlertPreferencesController.markAlertsRead)
)
router.post(
  '/notification-preferences/register-fcm',
  validateAccessToken,
  asyncMiddleware(adminAlertPreferencesController.registerFcm)
)

//!-----------------------------------Service Comparison (customer original vs agent invoice)------------------------------------>>>>
router.get('/bookings/:bookingId/service-comparison', asyncMiddleware(serviceComparisonController.getServiceComparison))


//!-----------------------------------Coupon Management------------------------------------>>>>
// Coupons (Legacy) are retired: Promotions make all new codes, and a legacy code is refused at checkout
// while Promotions are on. Creating or editing legacy coupons is switched off (kept here, not deleted);
// list, report, view and deactivate stay so past orders' coupons can still be looked at.
// router.post('/addCoupon', validateAccessToken, asyncMiddleware(couponController.createCoupon));
// List all coupons (with optional ?isActive=true&page=1&limit=20)
router.get('/getAllCoupons', validateAccessToken, asyncMiddleware(couponController.getAllCoupons));
// Coupon usage/discount report (must be before /:id to avoid route conflict)
router.get('/getCouponReport', validateAccessToken, asyncMiddleware(couponController.getCouponReport));
// Get single coupon with redemption history
router.get('/getCouponById/:id', validateAccessToken, asyncMiddleware(couponController.getCouponById));
// Update a coupon: switched off with addCoupon above (Coupons (Legacy) retired)
// router.put('/updateCoupon/:id', validateAccessToken, asyncMiddleware(couponController.updateCoupon));
// Deactivate (soft-delete) a coupon
router.delete('/deleteCoupon/:id', validateAccessToken, asyncMiddleware(couponController.deactivateCoupon));

//!-----------------------------------Service Discounts------------------------------------>>>>
// Service-level discount rules (per service/category/addon, per zone)
router.get('/serviceDiscounts', validateAccessToken, asyncMiddleware(serviceDiscountController.list));
router.get('/serviceDiscounts/:id', validateAccessToken, asyncMiddleware(serviceDiscountController.getById));
router.post('/serviceDiscounts', validateAccessToken, asyncMiddleware(serviceDiscountController.create));
router.put('/serviceDiscounts/:id', validateAccessToken, asyncMiddleware(serviceDiscountController.update));
router.delete('/serviceDiscounts/:id', validateAccessToken, asyncMiddleware(serviceDiscountController.remove));

//!-----------------------------------Maps / Gemini server proxies (keys stay on the API host)------------------------------------>>>>
router.get('/maps/geocode', asyncMiddleware(mapsGeocodeController.geocode));
router.post('/gemini/generate', asyncMiddleware(geminiController.generate));

//!-----------------------------------Banner & Offers------------------------------------>>>>
// Create / update accept multipart with field name `image` or `bannerImage` (mobile) and `webImage` (website).
router.post(
    '/createBanner',
    acceptBannerImage,
    asyncMiddleware(bannerController.createBanner)
);
router.get('/getAllBanners', asyncMiddleware(bannerController.getAllBanners));
router.patch(
    '/updateBanner/:id',
    acceptBannerImage,
    asyncMiddleware(bannerController.updateBanner)
);
router.delete('/deleteBanner/:id', asyncMiddleware(bannerController.deleteBanner));

//!-----------------------------------Enterprise Campaigns------------------------------------>>>>
// Auth, feature permission (promotion) and zone scope come from router.use above.
router.get('/campaigns', asyncMiddleware(campaignController.list));
router.get('/campaigns/:id', asyncMiddleware(campaignController.getById));
router.post('/campaigns', asyncMiddleware(campaignController.create));
router.put('/campaigns/:id', asyncMiddleware(campaignController.update));
router.get('/campaigns/:id/report', asyncMiddleware(campaignController.report));
router.delete('/campaigns/:id', asyncMiddleware(campaignController.remove));

// Promotions on one order (order management permission): view, and remove from an unpaid order.
const orderPromotionController = require('../controllers/Admin/orderPromotionController');
router.get('/orderPromotions/:bookingId', asyncMiddleware(orderPromotionController.get));
router.post('/orderPromotions/:bookingId/remove/:promotionId', asyncMiddleware(orderPromotionController.remove));
router.post('/orderPromotions/:bookingId/checkCode', asyncMiddleware(orderPromotionController.checkCode));
const customerCreditController = require('../controllers/Admin/customerCreditController');
router.get('/customerCredit/:customerId', asyncMiddleware(customerCreditController.get));
router.post('/customerCredit/:customerId/adjust', asyncMiddleware(customerCreditController.adjust));
// Customer unpaid fees ledger (cancellation / no-show / reschedule fees collected on a later bill).
const outstandingFeeController = require('../controllers/Admin/outstandingFeeController');
router.get('/outstandingFees', asyncMiddleware(outstandingFeeController.list));
router.post('/outstandingFees/backfill', asyncMiddleware(outstandingFeeController.backfill));
router.get('/outstandingFees/customer/:customerId', asyncMiddleware(outstandingFeeController.customer));
router.get('/outstandingFees/:id/events', asyncMiddleware(outstandingFeeController.events));
router.post('/outstandingFees/:id/waive', asyncMiddleware(outstandingFeeController.waive));

//!---------------------------------Support tickets---------------------------------//
const supportTicketController = require('../controllers/supportTicketController');
const supportPhotos = require('../services/support/supportFiles').multerUpload(multer, 10);
router.get('/supportTickets', asyncMiddleware(supportTicketController.adminList));
router.get('/supportTickets/meta', asyncMiddleware(supportTicketController.adminMeta));
router.get('/supportTickets/overview', asyncMiddleware(supportTicketController.adminOverview));
router.get('/supportTickets/customers', asyncMiddleware(supportTicketController.adminCustomerSearch));
router.get('/supportTickets/customers/:customerId/orders', asyncMiddleware(supportTicketController.adminCustomerOrders));
router.post('/supportTickets', asyncMiddleware(supportTicketController.adminCreate));
router.get('/supportTickets/:ticketId', asyncMiddleware(supportTicketController.adminGet));
router.post('/supportTickets/:ticketId/messages', supportPhotos.array('photos', 10), asyncMiddleware(supportTicketController.adminMessage));
router.patch('/supportTickets/:ticketId/status', asyncMiddleware(supportTicketController.adminStatus));
router.patch('/supportTickets/:ticketId/assign', asyncMiddleware(supportTicketController.adminAssign));
router.patch('/supportTickets/:ticketId/priority', asyncMiddleware(supportTicketController.adminPriority));
router.patch('/supportTickets/:ticketId/category', asyncMiddleware(supportTicketController.adminCategory));
router.patch('/supportTickets/:ticketId/manualReview', asyncMiddleware(supportTicketController.adminManualReview));
router.patch('/supportTickets/:ticketId/noReplyNeeded', asyncMiddleware(supportTicketController.adminNoReplyNeeded));
// Compensation from the ticket (refund, credit, coupon, shop credit): Support Tickets permission, no amount limit.
router.get('/supportTickets/:ticketId/compensations', asyncMiddleware(supportTicketController.adminCompensations));
router.get('/supportTickets/:ticketId/compensations/options', asyncMiddleware(supportTicketController.adminCompensationOptions));
router.post('/supportTickets/:ticketId/compensations/preview', asyncMiddleware(supportTicketController.adminCompensationPreview));
router.post('/supportTickets/:ticketId/compensations', asyncMiddleware(supportTicketController.adminCompensationGive));
router.get('/storageFeePolicies', asyncMiddleware(outstandingFeeController.storagePolicies));
router.put('/storageFeePolicies', asyncMiddleware(outstandingFeeController.saveStoragePolicy));
router.delete('/storageFeePolicies/:id', asyncMiddleware(outstandingFeeController.deleteStoragePolicy));

//!-----------------------------------Enterprise Promotions------------------------------------>>>>
router.get('/promotions', asyncMiddleware(promotionController.list));
router.get('/promotions/conflicts', asyncMiddleware(promotionController.conflicts));
// Simulation (admin tool — same engine as checkout)
router.post('/promotions/simulate', asyncMiddleware(promotionController.simulate));
router.get('/promotions/:id', asyncMiddleware(promotionController.getById));
router.post('/promotions', asyncMiddleware(promotionController.create));
router.put('/promotions/:id', asyncMiddleware(promotionController.update));
router.post('/promotions/:id/publish', asyncMiddleware(promotionController.publish));
router.post('/promotions/:id/pause', asyncMiddleware(promotionController.pause));
router.post('/promotions/:id/archive', asyncMiddleware(promotionController.archive));
router.post('/promotions/:id/status', asyncMiddleware(promotionController.changeStatus));
router.post('/promotions/:id/clone', asyncMiddleware(promotionController.clone));
router.get('/promotions/:id/analytics', asyncMiddleware(promotionController.analytics));
// Coupon codes under a promotion
router.post('/promotions/:id/coupons', asyncMiddleware(promotionController.addCoupon));
router.delete('/promotions/coupons/:couponId', asyncMiddleware(promotionController.removeCoupon));

//!-----------------------------------Refer a friend------------------------------------>>>>
// services/referrals/referralService.js, docs/REFERRALS.md
const referralAdminController = require('../controllers/Admin/referralController');
router.get('/referrals/summary', asyncMiddleware(referralAdminController.summary));
router.get('/referrals/referrers', asyncMiddleware(referralAdminController.referrers));
router.get('/referrals/settings', asyncMiddleware(referralAdminController.getSettings));
router.put('/referrals/settings', asyncMiddleware(referralAdminController.saveSettings));
router.get('/referrals/customer/:customerId', asyncMiddleware(referralAdminController.customer));
router.get('/referrals', asyncMiddleware(referralAdminController.list));
router.get('/referrals/:id', asyncMiddleware(referralAdminController.getOne));
router.post('/referrals/:id/review', asyncMiddleware(referralAdminController.review));

module.exports = router