const express = require("express");
const requireBookingInShop = require('../middlewares/requireBookingInShop');
const router = express();
//const agentAuthController = require("../controllers/Agent/agentAuth");
const agentAuthController = require("../controllers/Agent/authController");
const agentController = require("../controllers/Agent/agents");
const bagTagController = require("../controllers/Agent/bagTagController");
const bookingAttemptController = require("../controllers/Agent/bookingAttemptController");
const shopReviewAgentController = require("../controllers/Agent/shopReviewController");
const printerController = require("../controllers/Agent/printerController");
const acceptCapacityController = require("../controllers/Agent/acceptCapacityController");
const shopBusinessInfoController = require("../controllers/Agent/shopBusinessInfoController");
const adminController = require("../controllers/Admin/admin");
const asyncMiddleware = require("../middlewares/asyncHandler");
const { otpIssueIpLimit, otpVerifyIpLimit, passwordResetIpLimit } = require("../middlewares/otpRateLimit");
const checkPermissions = require("../middlewares/checkPermission");
const multer = require("multer");
const path = require("path");
const validateAccessToken = require("../middlewares/accessToken");
const accessTokenIfPresent = require("../middlewares/accessTokenIfPresent");
const {
    requireShopOwner,
    requireShopManagerOrOwner,
    requireShopStaff,
    requireCapability,
    requireAnyCapability,
    requireBookingAssignee,
    limitManagerTeamActions,
} = require("../middlewares/requireShopOwner");
const {
    postcodeAutocompleteRateLimit,
    postcodeValidateRateLimit,
} = require("../middlewares/postcodeRateLimit");
const { access } = require("fs");
const { route } = require("./driver");
const { DATE } = require("sequelize");
const { createDestinationDirectory } = require("../utils/destination");

//!--------------------------------------------------------Multer Middlewares---------------------------------------------------------//
//for profile Picture
const uploadProfilePic = multer.diskStorage({
    destination: (req, file, cb) => {
        const destinationPath = "./Public/Profile";
        createDestinationDirectory(destinationPath, cb);
    },
    filename: (req, file, cb) => {
        cb(
            null,
            "profile- " +
            req?.user?.id +
            "- " +
            Date.now() +
            path.extname(file.originalname)
        );
    },
});

const uploadProfile = multer({
    storage: uploadProfilePic,
});

//For Driver pickup and delivery picture proofs
const uploadProofsImg = multer.diskStorage({
    destination: (req, file, cb) => {
        const destinationPath = "./Public/driverProofs";
        createDestinationDirectory(destinationPath, cb);
    },
    filename: (req, file, cb) => {
        cb(
            null,
            "proofImg-" +
            req?.user?.id +
            "-" +
            Date.now() +
            path.extname(file.originalname)
        );
    },
});

const uploadPickDropProofs = multer({
    storage: uploadProofsImg,
});

//For Agent on Hold Image Upload
const onHoldImage = multer.diskStorage({
    destination: (req, file, cb) => {
        const destinationPath = "./Public/onHoldImages";

        createDestinationDirectory(destinationPath, cb);
    },
    filename: (req, file, cb) => {
        cb(
            null,
            "onHoldImg-" +
            req?.user?.id +
            "-" +
            Date.now() +
            path.extname(file.originalname)
        );
    },
});

const uploadonHoldImages = multer({
    storage: onHoldImage,
});

//!-----------------------------------------------------------------------------------------------------------------------------------------------------------------------------//

//!---------------------------------------------------------------------------Auth Module-------------------------------------------------------------------------------------//
//complete registration of Agent
router.post(
    "/registerAgent",
    uploadProfile.single("profileImage"),
    asyncMiddleware(agentAuthController.registerAgentWithOTP)
);

//verify otp for registration
router.post(
    "/verifyOTpSignUp",
    otpVerifyIpLimit,
    asyncMiddleware(agentAuthController.verifyOTpSignUp)
);

//Resend OTP
router.post("/resendotp", otpIssueIpLimit, asyncMiddleware(agentAuthController.resendOTP));
//User login
router.post("/loginUser", asyncMiddleware(agentAuthController.loginUser));
//Agent Employee login
router.post("/employeeLogin", asyncMiddleware(agentAuthController.employeeLogin));
//Agent Employee logout
router.get("/employeeLogout", validateAccessToken, asyncMiddleware(agentAuthController.employeeLogout));
//forgot password request through otp send to mail
router.post(
    "/forgetPasswordRequest",
    otpIssueIpLimit,
    asyncMiddleware(agentAuthController.forgetPasswordRequest)
);
//Verify OTP to change password
router.post(
    "/verifyOTPforPassword",
    otpVerifyIpLimit,
    asyncMiddleware(agentAuthController.verifyOTPforPassword)
);
//Change Password
router.post(
    "/changePasswordOTP",
    passwordResetIpLimit,
    asyncMiddleware(agentAuthController.changePasswordOTP)
);
//logout user and destroy the Token in redis
router.get(
    "/logout",
    validateAccessToken,
    asyncMiddleware(agentAuthController.logout)
);

// The app reports its current push token (start + Firebase token rotation)
router.post(
    "/deviceToken",
    validateAccessToken,
    asyncMiddleware(agentAuthController.updateDeviceToken)
);

//Delete agent account and all related data
router.delete(
    "/deleteAccount",
    validateAccessToken,
    asyncMiddleware(agentAuthController.deleteAccount)
);

//Agent Sesion Api
router.post(
    "/session",
    validateAccessToken,
    asyncMiddleware(agentAuthController.session)
);

// Shop registration writes (business information here; address, services and
// working hours below). A session, when sent, is verified first and decides the shop
// (the owner's own). LEGACY builds send none: services/Agent/shopRegistrationAccess.js
// says what such a request may still do, and SHOP_REGISTRATION_ALLOW_ANONYMOUS=false
// turns that off once every supported build sends the session.
router.post(
    "/addBusinessInfor",
    accessTokenIfPresent,
    asyncMiddleware(agentAuthController.agentBusinessInfo)
);

// Stripe Connect onboarding link for the signed-in owner's own shop account.
// A legacy ?connectAccountId= from installed builds is ignored: the account comes
// from the caller's shop, so nobody can get a link for another shop's payouts.
router.get(
    "/generateStripeOnboardingLink",
    validateAccessToken,
    requireShopOwner,
    asyncMiddleware(agentAuthController.generateStripeOnboardingLink)
);

// Read-only payout account for the signed-in owner's own shop: Stripe Connect
// status plus the bank (bank name, sort code, last 4) added in Stripe onboarding.
router.get(
    "/payoutAccount",
    validateAccessToken,
    requireShopOwner,
    asyncMiddleware(require("../controllers/Agent/payoutAccountController").getMyPayoutAccount)
);
// One-time Stripe Express Dashboard link to change the bank (null → use onboarding).
router.get(
    "/payoutAccount/manageLink",
    validateAccessToken,
    requireShopOwner,
    asyncMiddleware(require("../controllers/Agent/payoutAccountController").getMyPayoutManageLink)
);

//!-----------------------------------------------------------Drawer-----------------------------------------------------------------------//
//get Profile
router.get(
    "/getUserProfile",
    validateAccessToken,
    asyncMiddleware(agentAuthController.getUserProfile)
);
//Update Customer Profile
router.patch(
    "/updateUserProfile",
    validateAccessToken,
    uploadProfile.single("profileImage"),
    asyncMiddleware(agentAuthController.updateUserProfile)
);

//!-------------------------------------------------------------Agent Address Module---------------------------------------------------//
// Shop registration: the first shop address (session optional, see /addBusinessInfor).
router.post(
    "/agentAddressAdd",
    accessTokenIfPresent,
    asyncMiddleware(agentController.agentAddressAdd)
);
router.patch(
    "/agentAddressEdit",
    validateAccessToken,
    requireShopOwner, // shop address / services: owner only (as in the app)
    asyncMiddleware(agentController.agentAddressEdit)
);
router.get(
    "/getAgentAddress",
    validateAccessToken,
    asyncMiddleware(agentController.getAgentAddress)
);

router.get(
    "/getBookingHome",
    validateAccessToken,
    checkPermissions,
    asyncMiddleware(agentController.getBookingHome)
);

// Active accepted orders the agent must finish (or admin reassign) before
// closing the shop / logging out.
router.get(
    "/activeOrdersCount",
    validateAccessToken,
    asyncMiddleware(agentController.getActiveAssignedOrders)
);

//!------------------------------------------------------Agent Booking Api's-----------------------------------------------//
//Get Order for Agent
router.get(
    "/getAgentOrder",
    validateAccessToken,
    asyncMiddleware(agentController.getAgentOrder)
);
//Agent Accept Order
router.post(
    "/acceptOrder",
    validateAccessToken,
    requireCapability("canAcceptOrders"),
    asyncMiddleware(agentController.agentAcceptOrder)
);
// Rolling accept limit for this shop (used / limit / when it resets)
router.get(
    "/acceptCapacity",
    validateAccessToken,
    asyncMiddleware(acceptCapacityController.getAcceptCapacity)
);
//Agent reject/decline incoming booking (hidden from this agent only)
router.post(
    "/rejectOrder",
    validateAccessToken,
    requireCapability("canAcceptOrders"),
    checkPermissions,
    asyncMiddleware(agentController.agentRejectOrder)
);
// //Get Invoice Details for Agent
// router.get('/agentInvoiceMake',validateAccessToken,asyncMiddleware(agentController.orderDetailsforInvoice))
//Get All Services
router.get("/getAllServices", asyncMiddleware(adminController.getAllServices));
// Agent/admin support contact (zone-aware). Call button uses this — not customer phone.
router.get("/supportContact", validateAccessToken, asyncMiddleware(async (req, res) => {
    req.query.audience = "agent";
    return adminController.getSupportContact(req, res);
}));
//Agent upload proof Images
router.post(
    "/AddPickupDeliveryProof",
    validateAccessToken,
    checkPermissions,
    uploadPickDropProofs.array("Images", 10),
    requireBookingAssignee({ types: ["either"] }),
    asyncMiddleware(agentController.AddPickupDeliveryProof)
);
//Agent goes to pick order Byself and Mark order on the way driver
router.patch(
    "/agentBookingStatusOnTheWay/:bookingId",
    validateAccessToken,
    checkPermissions,
    requireBookingAssignee({ types: ["pickup"] }),
    asyncMiddleware(agentController.agentBookingStatusOnTheWay)
);
//Agent mark booking Status Arrived
router.patch(
    "/driverStatusArrived/:bookingId",
    validateAccessToken,
    checkPermissions,
    requireBookingAssignee({ types: ["pickup"] }),
    asyncMiddleware(agentController.driverStatusArrived)
);
// Live map tracking publisher bootstrap (Firebase RTDB custom token)
const liveTrackingController = require("../controllers/liveTrackingController");
router.get(
    "/live-tracking/:bookingId",
    validateAccessToken,
    checkPermissions,
    asyncMiddleware(liveTrackingController.getAgentLiveTracking)
);
// Whether "Start demo tracking" is available (admin testing switch in production)
router.get(
    "/live-tracking-demo",
    validateAccessToken,
    asyncMiddleware(liveTrackingController.getLiveTrackingDemoAvailability)
);
router.post(
    "/live-tracking/:bookingId/demo-stream",
    validateAccessToken,
    checkPermissions,
    asyncMiddleware(liveTrackingController.startDemoLiveTrackingStream)
);
router.delete(
    "/live-tracking/:bookingId/demo-stream",
    validateAccessToken,
    checkPermissions,
    asyncMiddleware(liveTrackingController.stopDemoLiveTrackingStream)
);
// The driver's round: order of stops (utils/driverRound.js)
const driverRoundController = require("../controllers/Agent/driverRoundController");
const runsJobs = requireAnyCapability([
    "canRunAssignedJobs",
    "canRunAssignedPickup",
    "canRunAssignedDelivery",
]);
// Hours on collections and deliveries (utils/driverHours.js)
const driverHoursController = require("../controllers/Agent/driverHoursController");
router.get("/driver-hours", validateAccessToken, requireAnyCapability(["canViewStaffActivity", "canRunAssignedJobs", "canRunAssignedPickup", "canRunAssignedDelivery"]), asyncMiddleware(driverHoursController.getHours));
router.get("/driver-hours/team", validateAccessToken, requireCapability("canViewStaffActivity"), asyncMiddleware(driverHoursController.getTeamHours));
router.get("/driver-shift", validateAccessToken, runsJobs, asyncMiddleware(driverHoursController.getShift));
router.post("/driver-shift/start", validateAccessToken, runsJobs, asyncMiddleware(driverHoursController.startShift));
router.post("/driver-shift/break/start", validateAccessToken, runsJobs, asyncMiddleware(driverHoursController.startBreak));
router.post("/driver-shift/break/end", validateAccessToken, runsJobs, asyncMiddleware(driverHoursController.endBreak));
router.post("/driver-shift/end", validateAccessToken, runsJobs, asyncMiddleware(driverHoursController.endShift));
router.post("/driver-shift/still-working", validateAccessToken, runsJobs, asyncMiddleware(driverHoursController.stillWorking));
router.post("/driver-hours/:employeeId(\\d+)/shift", validateAccessToken, requireCapability("canViewStaffActivity"), requireCapability("canAssignStaff"), asyncMiddleware(driverHoursController.controlShift));
router.post("/driver-shift/track", validateAccessToken, runsJobs, asyncMiddleware(driverHoursController.addTrack));
router.get("/driver-round", validateAccessToken, checkPermissions, runsJobs, asyncMiddleware(driverRoundController.getRound));
router.put("/driver-round", validateAccessToken, checkPermissions, runsJobs, asyncMiddleware(driverRoundController.saveRound));
router.post("/driver-round/drives", validateAccessToken, checkPermissions, runsJobs, asyncMiddleware(driverRoundController.saveDrives));
// Pickup/delivery attempt options after Arrived (grace, fail, unattended)
router.get(
    "/booking/:bookingId/attempt-options",
    validateAccessToken,
    checkPermissions,
    asyncMiddleware(bookingAttemptController.getAttemptOptions)
);
router.post(
    "/booking/:bookingId/attempt/fail",
    validateAccessToken,
    checkPermissions,
    asyncMiddleware(bookingAttemptController.markAttemptFailed)
);
router.post(
    "/booking/:bookingId/attempt/reschedule",
    validateAccessToken,
    checkPermissions,
    asyncMiddleware(bookingAttemptController.rescheduleAfterFail)
);
router.post(
    "/booking/:bookingId/attempt/unattended",
    validateAccessToken,
    checkPermissions,
    asyncMiddleware(bookingAttemptController.markAttemptUnattended)
);
//Agent boooking status update picking and inspeection
router.patch(
    "/agentInspectionStatus/:bookingId",
    validateAccessToken,
    checkPermissions,
    requireBookingInShop,
    asyncMiddleware(agentController.agentInspectionStatus)
);
//Agent Added the categories and items to make the Invoice
router.post(
    "/AgentAddSerivces",
    validateAccessToken,
    checkPermissions,
    requireBookingInShop.from((req) => req.body?.bookingId),
    asyncMiddleware(agentController.driverAddSerivces)
);
//Order Details of Specific Order
router.get(
    "/orderDetailsById",
    validateAccessToken,
    checkPermissions,
    asyncMiddleware(agentController.orderDetailsById)
);
//Bag tag QR scanned in the shop: which order, and what to do next
router.get(
    "/scanTag",
    validateAccessToken,
    checkPermissions,
    asyncMiddleware(bagTagController.scanTag)
);
//Driver made delivery to the Laundry Shop
router.patch(
    "/reachedAtDeliveryShopStatus/:bookingId",
    validateAccessToken,
    checkPermissions,
    requireBookingAssignee({ types: ["pickup"] }),
    asyncMiddleware(agentController.reachedAtDeliveryShopStatus)
);
//Laundry Washed At Laundry Shop
router.patch(
    "/laundryWashCompleted/:bookingId",
    validateAccessToken,
    checkPermissions,
    requireBookingInShop,
    asyncMiddleware(agentController.laundryWashCompleted)
);
//Driver out deliver Laundry to Customer
router.patch(
    "/laundryDeliverToCustomer/:bookingId",
    validateAccessToken,
    checkPermissions,
    requireBookingAssignee({ types: ["delivery"] }),
    asyncMiddleware(agentController.laundryDeliverToCustomer)
);
//Invoice Details of Order
router.get(
    "/invoiceCreation/:bookingId",
    validateAccessToken,
    checkPermissions,
    asyncMiddleware(agentController.invoiceCreation)
);
//Booking Details on the Basis of the filters
router.get(
    "/agentBookingFilters",
    validateAccessToken,
    checkPermissions,
    asyncMiddleware(agentController.agentBookingFilters)
);
// Lightweight tab badge counts only (no list data)
router.get(
    "/bookingCounts",
    validateAccessToken,
    checkPermissions,
    asyncMiddleware(agentController.getBookingCounts)
);
// Agent past orders — active, completed, cancelled, on hold
router.get(
    "/order-history",
    validateAccessToken,
    checkPermissions,
    asyncMiddleware(agentController.getAgentOrderHistory)
);
//Set Order To On Hold
router.patch(
    "/onHoldConformation",
    validateAccessToken,
    checkPermissions,
    uploadonHoldImages.fields([{ name: "onHoldImg", maxCount: 50 }]),
    requireBookingInShop.from(requireBookingInShop.onHoldRecordsBookingId),
    asyncMiddleware(agentController.onHoldConformation)
);
//Agent takes back an on-hold item put on hold by mistake (customer hasn't answered it)
router.post(
    "/onHoldWithdraw",
    validateAccessToken,
    checkPermissions,
    requireBookingInShop.from((req) => req.body?.bookingId),
    asyncMiddleware(agentController.withdrawOnHold)
);
//Agent Set onHold Order issue to resolved
router.patch(
    "/agentIssueResolved/:bookingId",
    validateAccessToken,
    checkPermissions,
    requireBookingInShop,
    asyncMiddleware(agentController.agentIssueResolved)
);
//Agent reached to deliver Laundry to customer
router.patch(
    "/driverReachedForDelivery/:bookingId",
    validateAccessToken,
    checkPermissions,
    requireBookingAssignee({ types: ["delivery"] }),
    asyncMiddleware(agentController.driverReachedForDelivery)
);
//Driver/Agent deliver delivery to customer
router.patch(
    "/bookingDeliverToCustomer/:bookingId",
    validateAccessToken,
    checkPermissions,
    requireBookingAssignee({ types: ["delivery"] }),
    asyncMiddleware(agentController.bookingDeliverToCustomer)
);
//invoice Details Tab Api
router.get(
    "/invoiceDetailTab",
    validateAccessToken,
    checkPermissions,
    asyncMiddleware(agentController.invoiceDetailTab)
);
// Save invoice as draft (no customer notification)
router.post(
    "/invoice/save-draft",
    validateAccessToken,
    checkPermissions,
    asyncMiddleware(agentController.saveInvoiceDraft)
);
// Get saved invoice draft
router.get(
    "/invoice/draft/:bookingId",
    validateAccessToken,
    checkPermissions,
    asyncMiddleware(agentController.getInvoiceDraft)
);
// Update existing invoice draft (sync by line id)
router.patch(
    "/invoice/update-draft",
    validateAccessToken,
    checkPermissions,
    asyncMiddleware(agentController.updateInvoiceDraft)
);

//Invoice Generate Status
router.patch(
    "/bookingInvoiceGeneratedStatusUpdated/:bookingId",
    validateAccessToken,
    checkPermissions,
    requireBookingInShop,
    asyncMiddleware(agentController.bookingInvoiceGeneratedStatusUpdated)
);
//Update Invoice
router.patch(
    "/updateInvoice",
    validateAccessToken,
    checkPermissions,
    requireBookingInShop.from((req) => req.body?.bookingId),
    asyncMiddleware(agentController.updateInvoice)
);
//Update Invoice OnHold Status
router.patch(
    "/agentUpdateInvoice",
    validateAccessToken,
    checkPermissions,
    requireBookingInShop.from((req) => req.body?.bookingId),
    asyncMiddleware(agentController.agentUpdateInvoice)
);
//!--------------------------------------------------------Agent Cancel Booking-----------------------------------------------------------//
//Agent Calcel Booking
router.post(
    "/agentCancelBooking",
    validateAccessToken,
    asyncMiddleware(agentController.agentCancelBooking)
);
//!----------------------------------------------------------Agent Driver--------------------------------------------------------------//
// Get All Agent Drivers
router.get(
    "/agnetDrivers",
    validateAccessToken,
    asyncMiddleware(agentController.agnetDrivers)
);
// Unassign reasons for Return / Unassign me dialogs
router.get(
    "/staffUnassignReasons",
    validateAccessToken,
    requireAnyCapability(["canAssignStaff", "canRunAssignedJobs"]),
    asyncMiddleware(agentController.getStaffUnassignReasons)
);
//Agent Assign Order To Driver (legacy path — pickup assign, no forced status 13)
router.patch(
    "/agentAssignBookingToLaundryDriver",
    validateAccessToken,
    requireCapability("canAssignStaff"),
    asyncMiddleware(agentController.agentAssignBookingToLaundryDriver)
);
// Assign pickup or delivery staff
router.patch(
    "/assignBookingStaff",
    validateAccessToken,
    requireCapability("canAssignStaff"),
    asyncMiddleware(agentController.assignBookingStaff)
);
// Unassign staff (return to shop owner).
// Assigners: any leg. Runners: only self-assigned leg (controller enforces).
router.patch(
    "/unassignBookingStaff",
    validateAccessToken,
    requireAnyCapability(["canAssignStaff", "canRunAssignedJobs"]),
    asyncMiddleware(agentController.unassignBookingStaff)
);
// Reassign staff
router.patch(
    "/reassignBookingStaff",
    validateAccessToken,
    requireCapability("canAssignStaff"),
    asyncMiddleware(agentController.reassignBookingStaff)
);
// Staff jobs monitor board (assigners see all; runners see own via controller)
router.get(
    "/staffJobs",
    validateAccessToken,
    requireAnyCapability(["canAssignStaff", "canRunAssignedJobs"]),
    asyncMiddleware(agentController.getStaffJobs)
);
//Agent Assign Order to Self
router.patch(
    "/agentPickupOrderBySelf",
    validateAccessToken,
    requireCapability("canAssignStaff"),
    asyncMiddleware(agentController.agentPickupOrderBySelf)
);
// Staff activity (assignment events + completed jobs).
// Drivers with canRunAssignedJobs may load this for self-only (controller forces employeeId).
router.get(
    "/staffActivity",
    validateAccessToken,
    requireAnyCapability(["canViewStaffActivity", "canRunAssignedJobs"]),
    asyncMiddleware(agentController.getStaffActivity)
);
// Auto-assign settings (owner only by default ceiling)
router.get(
    "/autoAssignSettings",
    validateAccessToken,
    requireCapability("canManageAutoAssign"),
    asyncMiddleware(agentController.getAutoAssignSettings)
);
router.put(
    "/autoAssignSettings",
    validateAccessToken,
    requireCapability("canManageAutoAssign"),
    asyncMiddleware(agentController.putAutoAssignSettings)
);
// Shop Star printer — settings shared by every device of the shop
router.get(
    "/printer",
    validateAccessToken,
    asyncMiddleware(printerController.getMyShopPrinter)
);
router.put(
    "/printer",
    validateAccessToken,
    requireShopManagerOrOwner,
    asyncMiddleware(printerController.putMyShopPrinter)
);
// Admin-requested print jobs, claimed by the one device that can reach the printer
router.get(
    "/printJobs/pending",
    validateAccessToken,
    asyncMiddleware(printerController.listPendingPrintJobs)
);
router.post(
    "/printJobs/:jobId/claim",
    validateAccessToken,
    asyncMiddleware(printerController.claimPrintJob)
);
router.post(
    "/printJobs/:jobId/complete",
    validateAccessToken,
    asyncMiddleware(printerController.completePrintJob)
);
// Per-employee capability overrides
router.get(
    "/employeeCapabilities/:employeeId",
    validateAccessToken,
    requireCapability("canManageTeam"),
    asyncMiddleware(agentController.getEmployeeCapabilities)
);
router.put(
    "/employeeCapabilities/:employeeId",
    validateAccessToken,
    requireCapability("canManageTeam"),
    limitManagerTeamActions({ permissions: true }),
    asyncMiddleware(agentController.putEmployeeCapabilities)
);
router.patch(
    "/employeeCapabilities/:employeeId",
    validateAccessToken,
    requireCapability("canManageTeam"),
    limitManagerTeamActions({ permissions: true }),
    asyncMiddleware(agentController.putEmployeeCapabilities)
);
//!--------------------------------------------Agent Add,roles,classifiedAs------------------------------------------//
//Add Roles (owner only — system roles 6/8 must not be casually mutated)
router.post(
    "/AddLaundryRoles",
    validateAccessToken,
    requireShopOwner,
    asyncMiddleware(agentController.addRole)
);
//Update Roles
router.patch(
    "/updateRoles",
    validateAccessToken,
    requireShopOwner,
    asyncMiddleware(agentController.updateRoles)
);
//Get Roles
router.get(
    "/getAllRoles",
    validateAccessToken,
    asyncMiddleware(agentController.getAllRoles)
);
//Add ClassifiedAs
router.post(
    "/addClassifiedAs",
    validateAccessToken,
    requireShopOwner,
    asyncMiddleware(agentController.addClassifiedAs)
);
//Get ClassifiedAs
router.get(
    "/getClassifiedAs",
    validateAccessToken,
    asyncMiddleware(agentController.getClassifiedAs)
);
//Add Features
router.post(
    "/addfeatures",
    validateAccessToken,
    requireShopOwner,
    asyncMiddleware(agentController.addfeatures)
);
//Get Features
router.get(
    "/getFeatures",
    validateAccessToken,
    asyncMiddleware(agentController.getFeatures)
);
//!--------------------------------------------------Agent Add,Update Employees---------------------------------------//
//Add Employee
router.post(
    "/addEmployee",
    validateAccessToken,
    requireCapability("canManageTeam"),
    uploadProfile.single("profileImage"),
    limitManagerTeamActions(),
    asyncMiddleware(agentController.addEmployee)
);
//update Employee
router.patch(
    "/updateEmployee",
    validateAccessToken,
    requireCapability("canManageTeam"),
    checkPermissions,
    uploadProfile.single("profileImage"),
    limitManagerTeamActions(),
    asyncMiddleware(agentController.updateEmployee)
);
//update Employee Status
router.patch(
    "/updateEmployeeStatus",
    validateAccessToken,
    requireCapability("canManageTeam"),
    checkPermissions,
    limitManagerTeamActions(),
    asyncMiddleware(agentController.changeEmployeeStatus)
);
// Soft-delete employee
router.delete(
    "/deleteEmployee/:employeeId",
    validateAccessToken,
    requireCapability("canManageTeam"),
    limitManagerTeamActions(),
    asyncMiddleware(agentController.deleteEmployee)
);
//Get All Employees
router.get(
    "/getAllEmployees",
    validateAccessToken,
    requireCapability("canManageTeam"),
    checkPermissions,
    asyncMiddleware(agentController.getAllEmployees)
);
//!-------------------------------------------------Agent Services----------------------------------------------------//
//Get Agent Services
router.get(
    "/getAgentServices",
    validateAccessToken,
    checkPermissions,
    asyncMiddleware(agentController.getAgentServices)
);
//Services Deatils for Showing
router.get(
    "/serviceDetail",
    validateAccessToken,
    checkPermissions,
    asyncMiddleware(agentController.serviceDetail)
);
//Edit Service Status
router.patch(
    "/editServiceStatus",
    validateAccessToken,
    checkPermissions,
    requireShopOwner, // shop address / services: owner only (as in the app)
    asyncMiddleware(agentController.editServiceStatus)
);
//!-------------------------------------------------------Customer Selected Services--------------------------------------------------//
router.get(
    "/customerServices",
    validateAccessToken,
    checkPermissions,
    asyncMiddleware(agentController.customerServices)
);
//Get Active Policies (cancellation, reschedule, no-show)
router.get(
    "/getActivePolicies",
    validateAccessToken,
    asyncMiddleware(agentController.getActivePolicies)
);
//Get all add-on services (admin catalog) for agent app
router.get(
    "/getAllAddOnServices",
    validateAccessToken,
    checkPermissions,
    asyncMiddleware(agentController.getAllAddOnServices)
);
//Get Customer Services For Updating Invoice
router.get(
    "/getCustomerServicestoUpdateInvoice",
    validateAccessToken,
    checkPermissions,
    asyncMiddleware(agentController.getCustomerServicestoUpdateInvoice)
);
//!=======================================================Get countries && cities==================================================//
router.get("/getCountries", asyncMiddleware(agentController.getCountries));
router.get("/getCities", asyncMiddleware(agentController.getCities));

//!----------------------------------------------------------Bussiness Information----------------------------------------------//
// Signed in: the caller's own shop (an employee reads the shop they work for) and
// `:userId` is ignored. No session: installed builds read these during shop
// registration, where the backend issues none yet, so the legacy `:userId` still
// selects the shop until the onboarding session ships (see
// controllers/Agent/shopBusinessInfoController.js and tests/agentRouteAuth.test.js).
// Admins: GET /admin/agents/:agentId/business-information.
router.get(
    "/getBussinessInforMation/:userId",
    accessTokenIfPresent,
    asyncMiddleware(shopBusinessInfoController.getBusinessInformation)
);
router.get(
    "/getBussinessWrkinghours/:userId",
    accessTokenIfPresent,
    asyncMiddleware(shopBusinessInfoController.getWorkingHours)
);
//Bussiness services info Add (shop registration; session optional, see /addBusinessInfor)
router.post(
    "/businesInfoAdded/:userId",
    accessTokenIfPresent,
    asyncMiddleware(agentAuthController.businesInfoAdded)
);
//Update Working Hours (registration and Profile; session optional, see /addBusinessInfor)
router.patch(
    "/workingHoursUpdate/:userId",
    accessTokenIfPresent,
    asyncMiddleware(agentAuthController.workingHoursUpdate)
);
// Platform operational hours bounds for agent's shop country (read-only)
router.get(
    "/platformOperationalHours",
    validateAccessToken,
    asyncMiddleware(shopBusinessInfoController.getPlatformOperationalHours)
);
//!-----------------------------------------OnHold Api----------------------------------------------------------------------//
//Get On Hold Options
router.get(
    "/getOnHoldOptions",
    asyncMiddleware(agentController.getOnHoldOptions)
);
//Get a role's default permissions (team screens; roles and their permission sets
//are internal configuration, so signed-in shops only)
router.get("/getPermissions", validateAccessToken, asyncMiddleware(agentController.getPermissions));
//Get getCustomerServicesForOnHold
router.get(
    "/getCustomerServicesForOnHold/:bookingId",
    validateAccessToken,
    checkPermissions,
    asyncMiddleware(agentController.getCustomerServicesForOnHold)
);
//Get print label tags data (order quantity × unitCount per line)
router.get(
    "/printLabelData/:bookingId",
    validateAccessToken,
    checkPermissions,
    requireBookingInShop,
    asyncMiddleware(agentController.printLabelData)
);
// Change which invoice line an on-hold item is about
router.patch(
    "/onHoldLine/:onHoldId",
    validateAccessToken,
    checkPermissions,
    asyncMiddleware(agentController.setOnHoldLine)
);
// Get rejectedServiceItems
router.get(
    "/rejectedServiceItems/:bookingId",
    validateAccessToken,
    checkPermissions,
    asyncMiddleware(agentController.rejectedServiceItems)
);
//!----------------------------------------------------------Stripe Intent Api----------------------------------------------------------//
router.patch(
    "/booking/:id/balance-payment-method",
    validateAccessToken,
    asyncMiddleware(agentController.setBalancePaymentMethod)
);
router.post(
    "/createIntentUsingStripeForAgent",
    validateAccessToken,
    asyncMiddleware(agentController.createIntentUsingStripeForAgent)
);
router.post(
    "/recordCashPayment",
    validateAccessToken,
    asyncMiddleware(agentController.recordCashPayment)
);
//!----------------------------------------------------------Performance Dashboard----------------------------------------------------------//
router.get(
    "/getPerformanceDashboard",
    validateAccessToken,
    requireCapability("canManageFinance"),
    asyncMiddleware(agentController.getPerformanceDashboard)
);
router.get(
    "/getOrderSummaryDashboard",
    validateAccessToken,
    requireCapability("canManageFinance"), // reports: finance access, as in the app
    asyncMiddleware(agentController.getOrderSummaryDashboard)
);
router.get(
    "/getShopPerformanceDashboard",
    validateAccessToken,
    requireCapability("canManageFinance"), // reports: finance access, as in the app
    asyncMiddleware(agentController.getShopPerformanceDashboard)
);
router.get(
    "/getEarningReportDashboard",
    validateAccessToken,
    requireCapability("canManageFinance"), // reports: finance access, as in the app
    asyncMiddleware(agentController.getEarningReportDashboard)
);
router.get(
    "/wallet",
    validateAccessToken,
    requireShopOwner,
    asyncMiddleware(agentController.getAgentWallet)
);
router.get(
    "/wallet/transactions",
    validateAccessToken,
    requireShopOwner,
    asyncMiddleware(agentController.getAgentWalletTransactions)
);
router.post(
    "/wallet/withdraw",
    validateAccessToken,
    requireShopOwner,
    asyncMiddleware(agentController.withdrawAgentWallet)
);
router.get(
    "/settlement",
    validateAccessToken,
    requireShopOwner,
    asyncMiddleware(agentController.getAgentSettlement)
);
router.post(
    "/cash-remittance",
    validateAccessToken,
    requireShopOwner,
    asyncMiddleware(agentController.submitCashRemittance)
);
router.get(
    "/cash-remittances",
    validateAccessToken,
    requireShopOwner,
    asyncMiddleware(agentController.listMyCashRemittances)
);

//!----------------------------Agent Postcode Lookup---------------------//
router.get(
    '/postcode/autocomplete',
    validateAccessToken,
    postcodeAutocompleteRateLimit,
    asyncMiddleware(agentController.autocompletePostcode)
);
router.post(
    '/postcode/validate',
    validateAccessToken,
    postcodeValidateRateLimit,
    asyncMiddleware(agentController.validatePostcode)
);
router.get(
    '/postcode/:postcode/address/:index',
    validateAccessToken,
    asyncMiddleware(agentController.getAddressById)
);
router.get(
    '/postcode/:postcode',
    validateAccessToken,
    asyncMiddleware(agentController.getAddressesByPostcode)
);

// Calendar subscription link (owners / managers: all shop jobs; drivers: their own)
router.get(
    "/calendar-feed",
    validateAccessToken,
    asyncMiddleware(require('../controllers/calendarController').agentFeed)
);
router.get(
    "/calendar-feed/events",
    validateAccessToken,
    asyncMiddleware(require('../controllers/calendarController').agentFeedEvents)
);
router.post(
    "/calendar-feed/reset",
    validateAccessToken,
    asyncMiddleware(require('../controllers/calendarController').agentResetFeed)
);

//!----------------------------------------------------------Notification APIs----------------------------------------------------------//
// On hold: remind the customer to answer (only when automatic reminders are off for the shop)
router.get(
    "/bookings/:bookingId/on-hold/reminder",
    validateAccessToken,
    require('../middlewares/requireBookingInShop'),
    asyncMiddleware(require('../controllers/onHoldReminderController').agentState)
);
router.post(
    "/bookings/:bookingId/on-hold/remind",
    validateAccessToken,
    checkPermissions,
    require('../middlewares/requireBookingInShop'),
    asyncMiddleware(require('../controllers/onHoldReminderController').agentRemind)
);
// Twilio SMS to customer at pickup / delivery reached
router.post(
    "/bookings/:bookingId/notify-customer",
    validateAccessToken,
    checkPermissions,
    asyncMiddleware(agentController.notifyCustomer)
);

// Send notification to customer using booking ID
router.post(
    '/sendNotificationToCustomer',
    validateAccessToken,
    checkPermissions,
    asyncMiddleware(agentController.sendNotificationToCustomer)
);

// Send notification to admin(s)
router.post(
    '/sendNotificationToAdmin',
    validateAccessToken,
    checkPermissions,
    asyncMiddleware(agentController.sendNotificationToAdmin)
);

// Send notification to multiple recipients (customer and/or admin)
router.post(
    '/sendNotificationToMultiple',
    validateAccessToken,
    checkPermissions,
    asyncMiddleware(agentController.sendNotificationToMultiple)
);

//!----------------------------Support tickets (Issues)---------------------//
const supportTicketController = require("../controllers/supportTicketController");
const supportPhotos = require("../services/support/supportFiles").multerUpload(multer, 10);
router.get("/support/categories", validateAccessToken, requireShopStaff, asyncMiddleware(supportTicketController.shopCategories));
router.get("/support/tickets", validateAccessToken, requireShopStaff, asyncMiddleware(supportTicketController.shopList));
router.post("/support/tickets", validateAccessToken, requireShopStaff, supportPhotos.array("photos", 10), asyncMiddleware(supportTicketController.shopCreate));
router.get("/support/tickets/:ticketId", validateAccessToken, requireShopStaff, asyncMiddleware(supportTicketController.shopGet));
router.post("/support/tickets/:ticketId/messages", validateAccessToken, requireShopStaff, supportPhotos.array("photos", 10), asyncMiddleware(supportTicketController.shopReply));
router.post("/support/tickets/:ticketId/solved", validateAccessToken, requireShopStaff, asyncMiddleware(supportTicketController.shopConfirm));
// Help & support: the questions written for shops and drivers (and for everyone), switched on.
router.get("/support/faqs", validateAccessToken, requireShopStaff, asyncMiddleware(async (req, res) => {
    const faqs = await require("../services/Admin/faqService").getAllFAQs({ status: true, audience: "shop" });
    return require("../utils/responseHelper").success(res, "FAQs", faqs.map((f) => ({ id: f.id, question: f.question, answer: f.answer, icon: f.icon || null })));
}));

//!----------------------------Shop Reviews Summary---------------------//
router.get(
    '/shopReviews/summary',
    validateAccessToken,
    asyncMiddleware(shopReviewAgentController.getShopReviewSummary)
);

module.exports = router;
