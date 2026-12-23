require("dotenv").config();
const { users,
    userType,
    booking,
    otpVerification,
    deviceToken,
    vehicleType,
    countries,
    cities,
    roles,
    zone,
    categories,
    service,
    subCategories,
    reason,
    machines,
    classifiedAs,
    servicePreferences,
    preferencesServiceName,
    onHoldOption,
    onHoldCustomerOption,
    addressDb,
    bookingHistory,
    customerSelectedService,
    OnHoldConfirmation,
    bookingStatus,
    driverInZones,
    bussinessInformation,
    proofOfDeliveries,
    bussinessWorkingHours,
    features,
    preferenceTypes,
    preferenceValues,
    agentSelectServices,
    serviceWithPreferences,
    units,
    billingDetails,
    serviceCategories } = require('../../models')
const sequelize = require('sequelize')
const { redact } = require("../../utils/redact");
const { Op } = require('sequelize')
const bcrypt = require('bcryptjs')
const jwt = require('jsonwebtoken')
const redisCli = require('../../redis/redis')
const staffGuard = require('../../utils/staffPrivilegeGuard');
const otpGenerator = require('otp-generator')
// Keep original customError for backward compatibility
const customError = require('../../middlewares/customError');

// Universal error handling
const { 
    ValidationError, 
    NotFoundError, 
    UnauthorizedError, 
    ConflictError 
} = require('../../middlewares/universalErrorHandler');
const ResponseHelper = require('../../utils/responseHelper');
const otpMail = require('../../helper/otpMail')
const error = require('../../middlewares/error')
const { stat } = require('fs')
const stripe = require('../stripe')
const {
    currentAppUnitsId,
    unitsConversion,
    unitsSymbolsAndRates,
    convertToBaseUnits,
} = require('../../utils/unitsManagement');
const { type } = require("os");
const { group } = require("console");
const { literal } = require('sequelize');
const { createCanvas } = require("canvas")
const JsBarcode = require("jsbarcode")
const fs = require("fs")
const path = require("path");
const geolib = require('geolib');

// Import services
const {
    dashboardService,
    customerService,
    driverService,
    orderService,
    serviceManagementService,
    dataService,
    shopManagementService,
    prefrencesServices,
    employeeManagementService,
    zoneManagementService,
    postcodeZoneService,
    vehicleManagementService,
    roleManagementService,
    cancellationPolicyService: cancellationPolicyServiceImport,
    noShowPolicyService,
    reschedulePolicyService,
    activePoliciesService,
    featureManagementService,
    locationManagementService,
    agentRegistrationService,
    agentApprovalService,
    reasonService,
    addOnServicesService,
    addOnCategoryService
} = require('../../services/Admin');
const shopVisitService = require('../../services/Admin/shopVisitService');

// Import FAQ and Blog services
const faqService = require('../../services/Admin/faqService');
const blogService = require('../../services/Admin/blogService');
const supportContactService = require('../../services/Admin/supportContactService');
const platformOperationalHoursService = require('../../services/Admin/platformOperationalHoursService');
const adminBookingAssignService = require('../../services/Admin/adminBookingAssignService');
const repairCatalogService = require('../../services/Admin/repairCatalogService');
const zoneCatalogService = require('../../services/Admin/zoneCatalogService');
const userBlockService = require('../../services/Admin/userBlockService');
const shopAssignmentPolicyService = require('../../services/Admin/shopAssignmentPolicyService');
const { applyAgentCommissionToZonePayload } = require('../../utils/agentCommission');
const accountDeletionReasonService = require('../../services/Admin/accountDeletionReasonService');
const customerOrderService = require('../../services/Customer/customerOrderService');
const { zoneIdFromRequest } = require('../../utils/adminZoneScope');
const { clampListLimit, clampPage } = require('../../utils/listLimit');
const { isExportRequest } = require('../../utils/listQuery');

//!----------------------------------Admin Dashboard-----------------------------------------//
async function adminDashboard(req, res) {
    const filters = {
        zoneId: zoneIdFromRequest(req),
        cityId: req.query.cityId,
        countryId: req.query.countryId,
        period: req.query.period || 'all',
        startDate: req.query.startDate,
        endDate: req.query.endDate,
    };
    const outObj = await dashboardService.getDashboardData(filters);
    return ResponseHelper.success(res, "Admin Dashboard Data", outObj);
}







//!----------------------------------Customer Management-----------------------------------------//

/*
  * Get All Customers
*/
async function getAllCustomers(req, res) {
    // search / status / zoneId / startDate / endDate / sortBy / sortDir / page / limit / export
    // Zone staff: enforceAdminZoneScope already forces query.zoneId from the JWT.
    const result = await customerService.getAllCustomers(req.query);
    return ResponseHelper.success(res, "All Customer Details", result);
}

/*
   * Customers Count
*/
async function customerCount(req, res) {
        const outObj = await customerService.getCustomerCount(req.scopedZoneId);
        return ResponseHelper.success(res, "All Customer Count", outObj);
}



/*
  * Specific Customer Details
*/
async function specificCustomerDetails(req, res) {
        const { customerId } = req.params;
        const output = await customerService.getSpecificCustomerDetails(customerId);
        return ResponseHelper.success(res, "Customer Order Details", output);
}


/*
  * Update Customer Details
*/
async function updateCustomer(req, res) {
    const { customerId } = req.params;
    const result = await customerService.updateCustomer(customerId, req.body || {});
    return ResponseHelper.success(res, "Customer updated successfully", result);
}

async function addCustomer(req, res) {
    const result = await customerService.addCustomer(req.body || {});
    return ResponseHelper.success(res, "Customer registered successfully", result);
}

/*
  * Delete Customer
*/
async function deleteCustomer(req, res) {
    const { customerId } = req.params;
    const result = await userBlockService.anonymizeAndDelete(customerId, 'customer');
    return ResponseHelper.success(res, "Customer data anonymized and account deleted", result);
}

/*
 * Block / Unblock any user type
 * Body: { userId, userType, reason? }
 * userType: customer | driver | agent | agent_employee | admin_employee
 */
async function blockUser(req, res) {
    const { userId, userType, reason } = req.body;
    if (!userId || !userType) {
        return ResponseHelper.error(res, "userId and userType are required", 400);
    }
    const result = await userBlockService.blockUser(userId, userType, reason || null);
    return ResponseHelper.success(res, result.message, result);
}

async function unblockUser(req, res) {
    const { userId, userType } = req.body;
    if (!userId || !userType) {
        return ResponseHelper.error(res, "userId and userType are required", 400);
    }
    const result = await userBlockService.unblockUser(userId, userType);
    return ResponseHelper.success(res, result.message, result);
}

async function getUserBlockStatus(req, res) {
    const { userId } = req.params;
    const result = await userBlockService.getBlockStatus(userId);
    return ResponseHelper.success(res, "Block status fetched", result);
}

/*
 * Shop routing restrictions (preferred head-start / marketplace hold).
 * Separate from block/unblock: this controls what work reaches the shop,
 * not whether the account can log in.
 */
async function getShopAssignmentPolicy(req, res) {
    const { shopUserId } = req.params;
    const result = await shopAssignmentPolicyService.getPolicy(shopUserId);
    let acceptCapacity = null;
    try {
        const { getShopAcceptCapacityStatus } = require("../../utils/shopAcceptCapacity");
        acceptCapacity = await getShopAcceptCapacityStatus(shopUserId);
    } catch (err) {
        console.warn(
            "[getShopAssignmentPolicy] acceptCapacity skipped:",
            err?.message || err
        );
    }
    return ResponseHelper.success(res, "Shop assignment policy fetched", {
        ...result,
        acceptCapacity,
    });
}

async function updateShopAssignmentPolicy(req, res) {
    const { shopUserId } = req.params;
    const result = await shopAssignmentPolicyService.setPolicy(
        shopUserId,
        req.body || {},
        req.user?.id || null
    );
    return ResponseHelper.success(res, "Shop assignment policy updated", result);
}


//!----------------------------------------------------Drivers Management--------------------------------------->>
/* 
 *  Drivers Count
*/
async function countTotalDrivers(req, res) {
        const outObj = await driverService.getDriverCount(req.scopedZoneId);
        return ResponseHelper.success(res, "All Counts Fetched", outObj);
}


/* 
 *  All Drivers Detail 
*/
async function allDriverMiniDetails(req, res) {
        // ?includeInactive=1 → directory view (blocked drivers included, with status)
        const includeInactive = ['1', 'true'].includes(String(req.query.includeInactive || '').toLowerCase());
        const driversWithBookingCounts = await driverService.getAllDriversWithStats({ includeInactive, zoneId: req.scopedZoneId });
        return ResponseHelper.success(res, "Drivers Details fetched", driversWithBookingCounts);
}


/* 
 *  All Drivers Detail 
*/
async function driverStatusChange(req, res) {
    const { driverId } = req.params;
    const result = await driverService.changeDriverStatus(driverId, false);
    return ResponseHelper.success(res, "Driver Status Updated", result);
}



/* 
 *   Specific Driver Detail  
*/
async function specificdriverDetail(req, res) {
    const { driverId } = req.params;
    const result = await driverService.getSpecificDriverDetails(driverId);
    return ResponseHelper.success(res, `All booking Fetched for Driver id:${driverId}`, result);
}

/*
 * Update Driver
*/
/** What a shop staff member (driver / manager) may do in the shop app: role limit, saved switches, result. */
async function getDriverCapabilities(req, res) {
    const employeeCapabilityService = require('../../services/Agent/employeeCapabilityService');
    const result = await employeeCapabilityService.getForAdmin(req.params.driverId);
    return ResponseHelper.success(res, 'Staff permissions fetched', result);
}

/** Sets what a shop staff member may do, within the role's limit. Body: { capabilities: { key: bool } }. */
async function putDriverCapabilities(req, res) {
    const employeeCapabilityService = require('../../services/Agent/employeeCapabilityService');
    const capsMap = req.body?.capabilities || {};
    const result = await employeeCapabilityService.setForAdmin(req.params.driverId, capsMap);
    return ResponseHelper.success(res, 'Staff permissions saved', result);
}

async function updateDriver(req, res) {
    const { driverId } = req.params;
    const { 
        firstName, 
        lastName, 
        email, 
        password,
        phoneNum, 
        countryCode,
        status,
        roleId
    } = req.body;

    // Handle profile image upload
    let profileImg = null;
    if (req.file) {
        let tempProfileImg = req.file.path;
        profileImg = tempProfileImg.replace(/\\/g, "/");
    }

    const data = {
        firstName,
        lastName,
        email,
        password,
        phoneNum,
        countryCode,
        status,
        roleId
    };

    const result = await driverService.updateDriver(driverId, data, profileImg);
    return ResponseHelper.success(res, "Driver updated successfully", result);
}

/*
 * Delete Driver — anonymize instead of hard delete
*/
async function deleteDriver(req, res) {
    const { driverId } = req.params;
    const result = await userBlockService.anonymizeAndDelete(driverId, 'driver');
    return ResponseHelper.success(res, "Driver data anonymized and account deleted", result);
}

/*
 * Add Driver by Laundry Shop ID
*/
async function addDriverByLaundryShop(req, res) {
    const {
        firstName,
        lastName,
        email,
        password,
        phoneNum,
        countryCode,
        roleId,
        laundaryShopId
    } = req.body;

    // Handle profile image upload
    let profileImg = null;
    if (req.file) {
        let tempProfileImg = req.file.path;
        profileImg = tempProfileImg.replace(/\\/g, "/");
    }

    const data = {
        firstName,
        lastName,
        email,
        password,
        phoneNum,
        countryCode,
        roleId: roleId || 6,
        laundaryShopId
    };

    data.createdByUserId = req.user?.id || null;
    const result = await driverService.addDriverByLaundryShop(data, profileImg);
    return ResponseHelper.success(res, "Driver added successfully", result);
}

//!----------------------------------------------------Orders Management-------------------------------------------------------------->>

/* 
 *  All Orders Counts
*/
async function ordersCount(req, res) {
        const filters = buildOrderListFilters(req);
        const outObj = await orderService.getOrderCount(filters);
        return ResponseHelper.success(res, "All Order Count", outObj);
}


/*
  * All Order Details - Optimized Version
*/
function buildOrderListFilters(req) {
    const filters = {};
    const zoneId = zoneIdFromRequest(req);
    if (zoneId) filters.zoneId = zoneId;
    if (req.query.shopId != null && String(req.query.shopId).trim() !== "") {
        filters.shopId = req.query.shopId;
    }
    if (req.query.status) filters.status = req.query.status;
    if (req.query.startDate) filters.startDate = req.query.startDate;
    if (req.query.endDate) filters.endDate = req.query.endDate;
    if (req.query.date) filters.date = req.query.date;
    if (req.query.search) filters.search = String(req.query.search).trim();
    if (req.query.recurringType) {
        filters.recurringType = String(req.query.recurringType).trim();
    }
    if (req.query.includeCounts != null) filters.includeCounts = req.query.includeCounts;
    if (req.query.sortBy) filters.sortBy = String(req.query.sortBy).trim();
    if (req.query.sortDir) filters.sortDir = String(req.query.sortDir).trim();
    // ?export=1 → whole filtered set in one window (capped) for CSV download.
    if (isExportRequest(req.query)) filters.exportMode = true;
    return filters;
}

async function allOrderDetails(req, res) {
        const page = clampPage(req.query.page);
        const limit = clampListLimit(req.query.limit, 20);
        const filters = buildOrderListFilters(req);

        const outObj = await orderService.getAllOrderDetails(filters, page, limit);
        return ResponseHelper.success(res, "All booking Details Fetched", outObj);
}



/*
  * Pending Orders - Optimized Version
*/
async function pendingOrders(req, res) {
        const page = clampPage(req.query.page);
        const limit = clampListLimit(req.query.limit, 20);
        const filters = buildOrderListFilters(req);
        const outObj = await orderService.getPendingOrders(page, limit, filters);
        return ResponseHelper.success(res, "All Pending Orders", outObj);
}




/*
  * Cancel Orders - Optimized Version
*/
async function allCancelOrders(req, res) {
    const page = clampPage(req.query.page);
    const limit = clampListLimit(req.query.limit, 20);
    const filters = buildOrderListFilters(req);
    const result = await orderService.getCancelledOrders(page, limit, filters);
    return ResponseHelper.success(res, "All Cancel Orders Details", result);
}




/*
  * Complete Orders - Optimized Version
*/
async function completeOrders(req, res) {
    const page = clampPage(req.query.page);
    const limit = clampListLimit(req.query.limit, 20);
    const filters = buildOrderListFilters(req);
    const result = await orderService.getCompletedOrders(page, limit, filters);
    return ResponseHelper.success(res, "All Completed Orders", result);
}

/*
  * Edit Order - Comprehensive Order Management
*/
async function editOrder(req, res) {
    const { orderId } = req.params;
    const orderData = req.body;
    const result = await orderService.editOrder(orderId, orderData, { adminUserId: req.user?.id || null });
    return ResponseHelper.success(res, "Order updated successfully", result);
}

/*
  * Get Single Order Details for Editing
*/
async function getOrderForEdit(req, res) {
    const { orderId } = req.params;
    const result = await orderService.getOrderForEdit(orderId);
    return ResponseHelper.success(res, "Order details fetched successfully", result);
}

/*
 * Admin pause / resume / cancel a customer's recurring frequency plan.
 * Body: { action: 'pause'|'resume'|'cancel', notes? }
 */
async function updateOrderRecurringPlan(req, res) {
    const { orderId } = req.params;
    const { action, notes, planId, paymentType } = req.body || {};

    if (!orderId && !planId) {
        throw new ValidationError('Order ID or planId is required');
    }
    if (!action) {
        throw new ValidationError('action is required (pause, resume, or cancel)');
    }

    const recurringBookingService = require('../../services/Customer/recurringBookingService');
    const plan = await recurringBookingService.updateRecurringPlanStatus({
        bookingId: orderId != null ? Number(orderId) : null,
        planId: planId != null ? Number(planId) : null,
        action,
        actor: 'admin',
        notes: notes || null,
        paymentType: paymentType || null,
    });

    const messages = {
        pause: 'Recurring service paused for this customer.',
        resume: 'Recurring service resumed for this customer.',
        cancel: 'Recurring service cancelled for this customer.',
    };
    const key = String(action).trim().toLowerCase();

    return ResponseHelper.success(res, messages[key] || 'Recurring plan updated', {
        recurringPlan: plan,
    });
}

/*
 * List recurring frequency plans for a customer (Customer Management).
 */
async function listCustomerRecurringPlansAdmin(req, res) {
    const { customerId } = req.params;
    if (!customerId) {
        throw new ValidationError('Customer ID is required');
    }
    const recurringBookingService = require('../../services/Customer/recurringBookingService');
    const plans = await recurringBookingService.listCustomerRecurringPlans(
        Number(customerId)
    );
    return ResponseHelper.success(res, 'Recurring plans fetched', { plans });
}

/*
 * Pause / resume / cancel a recurring plan from Customer Management.
 * Body: { action, notes?, planId? } — planId can also come from params.
 */
async function updateCustomerRecurringPlanAdmin(req, res) {
    const customerId = Number(req.params.customerId);
    const planId = Number(req.params.planId || req.body?.planId);
    const { action, notes, paymentType } = req.body || {};

    if (!customerId) {
        throw new ValidationError('Customer ID is required');
    }
    if (!planId) {
        throw new ValidationError('planId is required');
    }
    if (!action) {
        throw new ValidationError('action is required (pause, resume, or cancel)');
    }

    const { recurringPlan } = require('../../models');
    const planRow = await recurringPlan.findByPk(planId);
    if (!planRow || Number(planRow.customerId) !== customerId) {
        throw new NotFoundError('Recurring plan not found for this customer');
    }

    const recurringBookingService = require('../../services/Customer/recurringBookingService');
    const plan = await recurringBookingService.updateRecurringPlanStatus({
        planId,
        action,
        actor: 'admin',
        notes: notes || null,
        paymentType: paymentType || null,
    });

    const messages = {
        pause: 'Recurring service paused for this customer.',
        resume: 'Recurring service resumed for this customer.',
        cancel: 'Recurring service cancelled for this customer.',
    };
    const key = String(action).trim().toLowerCase();

    return ResponseHelper.success(res, messages[key] || 'Recurring plan updated', {
        recurringPlan: plan,
    });
}

/*
  * Get service details + booking selected services
*/
async function getServiceDetailWithBookingSelection(req, res) {
    const { bookingId } = req.params;
    const result = await orderService.getServiceDetailWithBookingSelection(bookingId);
    return ResponseHelper.success(res, "Service details with booking selection fetched successfully", result);
}

/*
  * Delete Order (Soft Delete)
*/
async function deleteOrder(req, res) {
    const { orderId } = req.params;
    const result = await orderService.deleteOrder(orderId);
    return ResponseHelper.success(res, "Order deleted successfully", result);
}

/*
 * Admin Update Invoice
 * Service-controller approach (logic in orderService).
 */
async function updateInvoice(req, res) {
    const result = await orderService.updateInvoice(req.body);
    return ResponseHelper.success(res, "Invoice updated successfully", result);
}


//!---------------------------------Service Management--------------------------------------->>

/*
  * Get Admin Service Types
*/
async function getAdminServicesWithCategories(req, res) {
    
        const outObj = await serviceManagementService.getAdminServicesWithCategories();
        return ResponseHelper.success(res, "All Services with Count Fetched", outObj);
    
}


/*
  * Add Service types
*/
async function addServiceTypes(req, res) {
    const { name, description } = req.body;
    let CategoryImg = null;

    if (req.file) {
        let tempImage = req.file.path;
        CategoryImg = tempImage.replace(/\\/g, "/")
    }

    const data = { ...req.body };
    if (CategoryImg) {
        data.image = CategoryImg;
    }

    const category = await categories.create(data);

    return ResponseHelper.success(res, "Service Type Added Successfully", category);
}



/*
  * Get SubCategories/Items
*/

async function getSubCategories(req, res) {
    
        const { categoryId } = req.params;
        const outObj = await serviceManagementService.getSubCategories(categoryId);
        return ResponseHelper.success(res, "All Items fetched", outObj);

}

/*
  * Get All Services and Categories for Order Edit
*/
async function getServicesAndCategoriesForOrderEdit(req, res) {
    const result = await serviceManagementService.getServicesAndCategoriesForOrderEdit();
    return ResponseHelper.success(res, "Services and Categories fetched successfully", result);
}


/*
  * Add SubCategories/Items
*/
async function addServiceItems(req, res) {
    const { name, price, categoryId } = req.body;
    const data = { ...req.body, status: true };
    const createSubCategory = await subCategories.create(data);
    return ResponseHelper.success(res, "SubCategory Added Successfully", createSubCategory);
}

//!----------------------------------------------------Employee Management--------------------------------------->>

/* 
 *  Get Admin Employee
*/
async function getAdminEmployess(req, res) {

    // ?includeInactive=1 → directory view (deactivated staff included, with status)
    const includeInactive = ['1', 'true'].includes(String(req.query.includeInactive || '').toLowerCase());
    const adminEmployees = await employeeManagementService.getAdminEmployees({ includeInactive, zoneId: req.scopedZoneId });

    return ResponseHelper.success(res, "Admin Employees", adminEmployees);

}

/* 
 *  Add Admin Employee
*/
async function addEmployee(req, res) {
    const { firstName, lastName, email, password, phoneNum, roleId, zoneId } = req.body;
    const adminId = req.user.id;
    await staffGuard.assertCanAssignRole(req.adminAuthz, roleId);
    const data = { ...req.body };
    const result = await employeeManagementService.addEmployee(data, adminId, req.scopedZoneId);
    return ResponseHelper.success(res, "Employee Added Successfully", result);
}


/*
  * Update Employee
*/
async function updateEmployee(req, res) {
    const { firstName, lastName, email, phoneNum, roleId, updatePassword, employeeId } = req.body;
    await staffGuard.assertCanEditAccount(req.adminAuthz, req.user.id, employeeId, { nextRoleId: roleId });
    const data = { ...staffGuard.cleanStaffFields(req.body), employeeId, updatePassword };
    const result = await employeeManagementService.updateEmployee(data, req.scopedZoneId);
    return ResponseHelper.success(res, "Employee Updated Successfully", result);
}


/*
    * Change Employee status
*/
async function changeEmployeeStatus(req, res) {
    const { status, employeeId } = req.body;
    await staffGuard.assertCanEditAccount(req.adminAuthz, req.user.id, employeeId, { status });
    const result = await employeeManagementService.changeEmployeeStatus(employeeId, status);
    return ResponseHelper.success(res, "Employee Status Updated", result);
}

/*
 * Get Specific Admin Employee
 */
async function getAdminEmployeeDetail(req, res) {
    const { employeeId } = req.params;

    if (!employeeId) {
        return ResponseHelper.error(res, "Employee ID is required", 400);
    }

    const result = await employeeManagementService.getAdminEmployeeDetail(employeeId);
    return ResponseHelper.success(res, "Admin Employee Detail", result);
}

/*
 * Update Admin Employee
 */
async function updateAdminEmployee(req, res) {
    const { employeeId } = req.body;

    if (!employeeId) {
        return ResponseHelper.error(res, "Employee ID is required", 400);
    }

    const { roleId, updatePassword, status } = req.body;
    await staffGuard.assertCanEditAccount(req.adminAuthz, req.user.id, employeeId, { nextRoleId: roleId, status });
    const data = { ...staffGuard.cleanStaffFields(req.body), employeeId, updatePassword };
    const result = await employeeManagementService.updateAdminEmployee(data);
    return ResponseHelper.success(res, "Admin Employee Updated Successfully", result);
}

/*
 * Delete Admin Employee — anonymize PII
 */
async function deleteAdminEmployee(req, res) {
    const { employeeId } = req.params;
    if (!employeeId) {
        return ResponseHelper.error(res, "Employee ID is required", 400);
    }
    const result = await userBlockService.anonymizeAndDelete(employeeId, 'admin_employee');
    return ResponseHelper.success(res, "Admin Employee data anonymized and account deleted", result);
}

/*
 * Add Agent Employee
 */
async function addAgentEmployee(req, res) {
    const {
        firstName,
        lastName,
        email,
        password,
        phoneNum,
        countryCode,
        roleId,
        agentId,
        shopBusinessId,
    } = req.body;

    if (!agentId && !shopBusinessId) {
        return ResponseHelper.error(res, "Please choose the shop this employee works for.", 400);
    }

    let profileImg = null;
    if (req.file) {
        let tempProfileImg = req.file.path;
        profileImg = tempProfileImg.replace(/\\/g, "/");
    }

    const data = { ...req.body, createdByUserId: req.user?.id || null };
    delete data.createdVia;
    const result = await employeeManagementService.addAgentEmployee(data, profileImg, agentId);
    return ResponseHelper.success(res, "Employee Added Successfully", result);
}

/*
 * Update Agent Employee
 */
async function updateAgentEmployee(req, res) {
    const {
        firstName,
        lastName,
        email,
        phoneNum,
        roleId,
        updatePassword,
        employeeId
    } = req.body;

    if (!employeeId) {
        return ResponseHelper.error(res, "Employee ID is required", 400);
    }

    let profileImg = null;
    if (req.file) {
        const tempProfileImg = req.file.path;
        profileImg = path.join('Public', 'Profile', path.basename(tempProfileImg));
        profileImg = profileImg.replace(/\\/g, "/");
    }

    staffGuard.assertShopStaffRole(roleId);
    await staffGuard.assertCanEditAccount(req.adminAuthz, req.user.id, employeeId, {});
    const data = { ...staffGuard.cleanStaffFields(req.body), employeeId, updatePassword };
    const result = await employeeManagementService.updateAgentEmployee(data, profileImg);
    return ResponseHelper.success(res, "Employee Updated Successfully", result);
}

/*
 * Change Agent Employee Status
 */
async function changeAgentEmployeeStatus(req, res) {
    const { status, employeeId } = req.body;
    
    if (!employeeId) {
        return ResponseHelper.error(res, "Employee ID is required", 400);
    }
    
    if (status === undefined || status === null) {
        return ResponseHelper.error(res, "Status is required", 400);
    }
    
    const result = await employeeManagementService.changeAgentEmployeeStatus(employeeId, status);
    return ResponseHelper.success(res, "Employee Status Updated", result);
}

/*
 * Get All Agent Employees
 */
async function getAllAgentEmployees(req, res) {
    const { agentId } = req.params;
    
    if (!agentId) {
        return ResponseHelper.error(res, "Agent ID is required", 400);
    }
    
    const result = await employeeManagementService.getAllAgentEmployees(agentId);
    return ResponseHelper.success(res, "All Employee Fetched", result);
}

/*
 * Delete Agent Employee — anonymize PII
 */
async function deleteAgentEmployee(req, res) {
    const { employeeId } = req.params;
    if (!employeeId) {
        return ResponseHelper.error(res, "Employee ID is required", 400);
    }
    const result = await userBlockService.anonymizeAndDelete(employeeId, 'agent_employee');
    return ResponseHelper.success(res, "Agent Employee data anonymized and account deleted", result);
}


    //!----------Agent Registration Management---------//

/*
 * List agents pending admin approval
 */
async function getPendingAgents(req, res) {
    const agents = await agentApprovalService.getPendingAgents(req.scopedZoneId);
    return ResponseHelper.success(res, "Pending agents fetched", { agents });
}

/*
 * Everything a shop gave when it registered (admin review screen)
 */
async function getAgentRegistration(req, res) {
    const registration = await agentApprovalService.getAgentRegistration(req.params.agentId);
    return ResponseHelper.success(res, "Agent registration fetched", registration);
}

/*
 * Physical shop visits (optional in-person check of a shop)
 */
async function getShopVisits(req, res) {
    const result = await shopVisitService.listVisits(req.params.agentId);
    return ResponseHelper.success(res, "Shop visits fetched", result);
}

async function getShopVisit(req, res) {
    const visit = await shopVisitService.getVisit(req.params.agentId, req.params.visitId);
    return ResponseHelper.success(res, "Shop visit fetched", { visit });
}

async function createShopVisit(req, res) {
    const adminId = req.user?.id || null;
    let name = null;
    if (adminId) {
        const admin = await users.findByPk(adminId, { attributes: ['firstName', 'lastName', 'email'] });
        name = admin ? [admin.firstName, admin.lastName].filter(Boolean).join(' ').trim() || admin.email : null;
    }
    const visit = await shopVisitService.createVisit(req.params.agentId, req.body, { id: adminId, name });
    return ResponseHelper.success(res, "Shop visit saved", { visit });
}

async function getRejectedAgents(req, res) {
    const agents = await agentApprovalService.getRejectedAgents(req.scopedZoneId);
    return ResponseHelper.success(res, "Rejected agents fetched", { agents });
}

/*
 * Approve or reject an agent
 */
async function updateAgentApproval(req, res) {
    const { agentId } = req.params;
    const { action, reason, reasons, note } = req.body;

    if (!action) {
        throw new ValidationError('action is required (approve, reject or reopen)');
    }

    const result = await agentApprovalService.updateAgentApproval(
        agentId,
        action,
        reason,
        { reasons, note }
    );

    const message =
        action === 'approve'
            ? result.restored
                ? 'Agent restored and approved successfully'
                : 'Agent approved successfully'
            : action === 'reopen'
                ? 'Moved back to review'
                : 'Agent rejected successfully';

    return ResponseHelper.success(res, message, result);
}

/*
 * Register Agent (Admin Side)
 */
async function registerAgent(req, res) {
    const { 
        firstName, 
        lastName, 
        password, 
        phoneNum, 
        countryId, 
        cityId, 
        email, 
        countryCode,
        registrationStatus,
    } = req.body;

    // Handle profile image upload
    let profileImg = null;
    if (req.file) {
        let tempProfileImg = req.file.path;
        profileImg = tempProfileImg.replace(/\\/g, "/");
    }

    const data = {
        firstName,
        lastName,
        password,
        phoneNum,
        countryId,
        cityId,
        email,
        countryCode,
        registrationStatus,
    };

    const result = await agentRegistrationService.registerAgent(data, profileImg);
    const message = result.agentApprovalStatus === 'pending'
        ? 'Shop saved in Onboarding Requests'
        : 'Agent registered successfully';
    return ResponseHelper.success(res, message, result);
}

/*
 * Add Business Information to Agent
 */
async function addAgentBusinessInfo(req, res) {
    const { userId } = req.params;
    const { 
        shopName, 
        matchProfileOptions, 
        otherText, 
        machineryCount, 
        serviceTimes,
        streetAddress,
        province,
        postalCode,
        district,
        lat,
        lng,
        coordinates,
        addressType,
        zoneId
    } = req.body;

    const data = { ...req.body };
    const result = await agentRegistrationService.addBusinessInformation(data, userId);
    return ResponseHelper.success(res, "Business information added successfully", result);
}

/*
 * Add Services to Agent
 */
async function addAgentServices(req, res) {
    const { userId } = req.params;
    const { services } = req.body;

    const data = { services };
    const result = await agentRegistrationService.addAgentServices(data, userId);
    return ResponseHelper.success(res, "Services added successfully", result);
}

/*
 * Update Agent Working Hours
 */
async function updateAgentWorkingHours(req, res) {
    const { userId } = req.params;
    const { bussinessWorkingDays } = req.body;

    const data = { ...req.body };
    const result = await agentRegistrationService.updateWorkingHours(data, userId);
    return ResponseHelper.success(res, "Working hours updated successfully", result);
}

/*
 * Get Agent Complete Information
 */
async function getAgentCompleteInfo(req, res) {
    const { userId } = req.params;
    
    const result = await agentRegistrationService.getAgentCompleteInfo(userId);
    return ResponseHelper.success(res, "Agent information fetched successfully", result);
}

/*
 * Add Agent Address
 */
async function addAgentAddress(req, res) {
    const { userId } = req.params;
    const {
        streetAddress,
        district,
        province,
        lat,
        lng,
        coordinates,
        addressType,
        postalcode
    } = req.body;

    const data = {
        streetAddress,
        district,
        province,
        lat,
        lng,
        coordinates,
        addressType,
        postalcode
    };

    const result = await agentRegistrationService.addAgentAddress(data, userId);
    return ResponseHelper.success(res, "Agent address added successfully", result);
}

/*
 * Edit Agent Address
 */
async function editAgentAddress(req, res) {
    const { userId } = req.params;
    const {
        streetAddress,
        district,
        province,
        lat,
        lng,
        coordinates,
        addressType,
        postalcode
    } = req.body;

    const data = {
        streetAddress,
        district,
        province,
        lat,
        lng,
        coordinates,
        addressType,
        postalcode
    };

    const result = await agentRegistrationService.editAgentAddress(data, userId);
    return ResponseHelper.success(res, "Agent address updated successfully", result);
}

/*
 * Get Agent Address
 */
async function getAgentAddress(req, res) {
    const { userId } = req.params;
    
    const result = await agentRegistrationService.getAgentAddress(userId);
    return ResponseHelper.success(res, "Agent address fetched successfully", result);
}

/*
 * Get Shop Address with Business Info
 */
async function getShopAddress(req, res) {
    const { userId } = req.params;
    
    const result = await agentRegistrationService.getShopAddress(userId);
    return ResponseHelper.success(res, "Shop address fetched successfully", result);
}
//!------------------------Admin Create Roles,Classicifations,Permissions-------------------------//

/*
   * Add Roles
*/

async function addRole(req, res) {
    const { name, permissionRole } = req.body;
    const data = { ...req.body };
    await staffGuard.assertCanSetRolePermissions(req.adminAuthz, null, permissionRole);
    const result = await roleManagementService.addRole(data);
    return ResponseHelper.success(res, "Role and Permission Added Successfully", result);
}


/*
   * Update Roles
*/
async function updateRoles(req, res) {
    const { id, roleId, ...updateData } = req.body;
    const roleIdToUse = roleId || id;
    
    if (!roleIdToUse) {
        throw new ValidationError('Role ID is required');
    }
    
    await staffGuard.assertCanSetRolePermissions(req.adminAuthz, roleIdToUse, updateData.permissionRole);
    const result = await roleManagementService.updateRole(roleIdToUse, updateData);
    return ResponseHelper.success(res, "Role updated", result);
}


/*
  * Get All Roles
*/
async function getAllRoles(req, res) {
    const audience = (req.query.audience || 'all').toString();
    const getRoles = await roleManagementService.getAllRoles({ audience });
    return ResponseHelper.success(res, "Get All Roles", getRoles);
}

/*
   * Add Classified
*/
async function addClassifiedAs(req, res) {
    const { name } = req.body;
    const data = { ...req.body };
    const result = await featureManagementService.addClassifiedAs(data);
    return ResponseHelper.success(res, "Added the classified As", result);
}


/*
   * Get ClassifiedAs
*/
async function getClassifiedAs(req, res) {
    const findData = await featureManagementService.getClassifiedAs();
    return ResponseHelper.success(res, "Fetched All ClassifiedAs Roles", findData);
}



/*
   * Add Features
*/
async function addfeatures(req, res) {
    const { title, status, featureOf, key } = req.body;
    const data = { ...req.body };
    const result = await featureManagementService.addFeature(data);
    return ResponseHelper.success(res, "Feature Added", result);
}


/*
   * Get Features
*/
async function getFeatures(req, res) {
    const findFeature = await featureManagementService.getFeatures();
    return ResponseHelper.success(res, "All Features Fetched", findFeature);
}


/*
   * Delete Feature
*/
async function deleteFeature(req, res) {
    const { featureId } = req.params;
    const result = await featureManagementService.deleteFeature(featureId);
    return ResponseHelper.success(res, "Feature Deleted Successfully", result);
}


//!------------------------------------------------------------Shop Management------------------------------------------------->>>>>>>

/*
   * Shop Counts
*/
async function getShopInformation(req, res) {

        const outObj = await shopManagementService.getShopInformation(req.scopedZoneId);
        return ResponseHelper.success(res, "Shops Information Fetched", outObj);

}


/*
   * All Shops Data
*/
function buildShopListFilters(req) {
    const filters = {};
    const zoneId = zoneIdFromRequest(req);
    if (zoneId) filters.zoneId = zoneId;
    if (req.query.status) filters.status = req.query.status;
    if (req.query.startDate) filters.startDate = req.query.startDate;
    if (req.query.endDate) filters.endDate = req.query.endDate;
    if (req.query.date) filters.date = req.query.date;
    if (req.query.search) filters.search = String(req.query.search).trim();
    if (req.query.page) filters.page = req.query.page;
    if (req.query.limit) filters.limit = req.query.limit;
    // ?export=1 → whole filtered set in one window (capped) for CSV download.
    if (isExportRequest(req.query)) filters.exportMode = true;
    return filters;
}

async function shopsData(req, res) {
        const filters = buildShopListFilters(req);
        const outObj = await shopManagementService.getShopsData(filters);
        return ResponseHelper.success(res, "Shop Information Data", outObj);
}

/*
   * Single Shops Data
*/
async function singleShopData(req, res) {

        const { Id } = req.params;
        const shopData = await shopManagementService.getSingleShopData(Id);
        return ResponseHelper.success(res, "Single Shop Data", shopData);

}

/*
 * Update a shop's profile + settings from the admin shop-detail Settings tab.
 * PATCH /admin/updateLaundryShop/:id
 */
async function updateLaundryShop(req, res) {
    const { id } = req.params;
    const shopData = await shopManagementService.updateLaundryShop(id, req.body || {});
    return ResponseHelper.success(res, "Shop updated successfully", shopData);
}

/*
   * Delete Shop (Soft Delete)
*/
async function deleteShop(req, res) {
    const { shopId } = req.params;
    const result = await shopManagementService.deleteShop(shopId);
    return ResponseHelper.success(res, "Shop deleted successfully", result);
}


/*
   * Get Shop Employees
*/
async function getShopEmployees(req, res) {

        const { bussinessId } = req.params;
        const findEmployees = await shopManagementService.getShopEmployees(bussinessId);
        return ResponseHelper.success(res, "Employee Data Fetched", findEmployees);

}

/*
 * Get All Employees with Shop Information
 */
async function getAllEmployeesWithShopInfo(req, res) {
    const result = await shopManagementService.getAllEmployeesWithShopInfo(req.scopedZoneId);
    return ResponseHelper.success(res, "All Employees with Shop Information Fetched", result);
}


//!---------------------------------Cancellation Policy Management--------------------------------------->>

/*
 * Create Cancellation Policy
 */
async function createCancellationPolicyController(req, res) {
    const userId = req.user.id;
    const policyData = {
        ...req.body,
        createdBy: userId
    };
    const result = await cancellationPolicyServiceImport.createCancellationPolicy(policyData);
    return ResponseHelper.success(res, "Cancellation policy created successfully", result);
}

/*
 * Get Cancellation Policy by ID
 */
async function getCancellationPolicyByIdController(req, res) {
    const { id } = req.params;
    const result = await cancellationPolicyServiceImport.getCancellationPolicyById(id);
    return ResponseHelper.success(res, "Cancellation policy details", result);
}

/*
 * Get All Cancellation Policies
 */
/**
 * Shared filters for the policy lists (cancellation / no-show / reschedule).
 * Query: isActive, isDefault, zoneId, search, page, limit, export=1.
 */
function buildPolicyListFilters(req) {
    return {
        isActive: req.query.isActive,
        isDefault: req.query.isDefault,
        zoneId: req.query.zoneId ? parseInt(req.query.zoneId) : undefined,
        search: req.query.search,
        page: clampPage(req.query.page),
        limit: clampListLimit(req.query.limit, 10),
        // ?export=1 → whole filtered set in one window (capped) for CSV download.
        exportMode: isExportRequest(req.query),
    };
}

async function getAllCancellationPoliciesController(req, res) {
    const filters = buildPolicyListFilters(req);
    const result = await cancellationPolicyServiceImport.getAllCancellationPolicies(filters);
    return ResponseHelper.success(res, "All cancellation policies", result);
}

/*
 * Update Cancellation Policy
 */
async function updateCancellationPolicyController(req, res) {
    const { id } = req.params;
    const userId = req.user.id;
    const result = await cancellationPolicyServiceImport.updateCancellationPolicy(id, req.body, userId);
    return ResponseHelper.success(res, "Cancellation policy updated successfully", result);
}

/*
 * Delete Cancellation Policy
 */
async function deleteCancellationPolicyController(req, res) {
    const { id } = req.params;
    const result = await cancellationPolicyServiceImport.deleteCancellationPolicy(id);
    return ResponseHelper.success(res, result.message, { policyId: result.policyId });
}

/*
 * Set Default Cancellation Policy
 */
async function setDefaultCancellationPolicyController(req, res) {
    const { id } = req.params;
    const userId = req.user.id;
    const result = await cancellationPolicyServiceImport.setDefaultCancellationPolicy(id, userId);
    return ResponseHelper.success(res, "Default cancellation policy set successfully", result);
}

/*
 * Toggle Cancellation Policy Status
 */
async function toggleCancellationPolicyStatusController(req, res) {
    const { id } = req.params;
    const userId = req.user.id;
    const result = await cancellationPolicyServiceImport.toggleCancellationPolicyStatus(id, userId);
    return ResponseHelper.success(res, "Cancellation policy status toggled successfully", result);
}

/*
 * Get Active Cancellation Policy
 */
async function getActiveCancellationPolicyController(req, res) {
    const zoneId = req.query.zoneId ? parseInt(req.query.zoneId) : null;
    const result = await cancellationPolicyServiceImport.getActiveCancellationPolicy(zoneId);
    return ResponseHelper.success(res, "Active cancellation policy", result);
}

/*
 * Get Cancellation Policy Statistics
 */
async function getCancellationPolicyStatisticsController(req, res) {
    const zoneId = req.query.zoneId ? parseInt(req.query.zoneId) : null;
    const result = await cancellationPolicyServiceImport.getCancellationPolicyStatistics(zoneId);
    return ResponseHelper.success(res, "Cancellation policy statistics", result);
}


//!---------------------------------No-Show Policy Management--------------------------------------->>

/*
 * Create No-Show Policy
 */
async function createNoShowPolicyController(req, res) {
    const userId = req.user.id;
    const policyData = {
        ...req.body,
        createdBy: userId
    };
    const result = await noShowPolicyService.createNoShowPolicy(policyData);
    return ResponseHelper.success(res, "No-show policy created successfully", result);
}

/*
 * Get No-Show Policy by ID
 */
async function getNoShowPolicyByIdController(req, res) {
    const { id } = req.params;
    const result = await noShowPolicyService.getNoShowPolicyById(id);
    return ResponseHelper.success(res, "No-show policy details", result);
}

/*
 * Get All No-Show Policies
 */
async function getAllNoShowPoliciesController(req, res) {
    const filters = buildPolicyListFilters(req);
    const result = await noShowPolicyService.getAllNoShowPolicies(filters);
    return ResponseHelper.success(res, "All no-show policies", result);
}

/*
 * Update No-Show Policy
 */
async function updateNoShowPolicyController(req, res) {
    const { id } = req.params;
    const userId = req.user.id;
    const result = await noShowPolicyService.updateNoShowPolicy(id, req.body, userId);
    return ResponseHelper.success(res, "No-show policy updated successfully", result);
}

/*
 * Delete No-Show Policy
 */
async function deleteNoShowPolicyController(req, res) {
    const { id } = req.params;
    const result = await noShowPolicyService.deleteNoShowPolicy(id);
    return ResponseHelper.success(res, result.message, { policyId: result.policyId });
}

/*
 * Set Default No-Show Policy
 */
async function setDefaultNoShowPolicyController(req, res) {
    const { id } = req.params;
    const userId = req.user.id;
    const result = await noShowPolicyService.setDefaultNoShowPolicy(id, userId);
    return ResponseHelper.success(res, "Default no-show policy set successfully", result);
}

/*
 * Toggle No-Show Policy Status
 */
async function toggleNoShowPolicyStatusController(req, res) {
    const { id } = req.params;
    const userId = req.user.id;
    const result = await noShowPolicyService.toggleNoShowPolicyStatus(id, userId);
    return ResponseHelper.success(res, "No-show policy status toggled successfully", result);
}

/*
 * Get Active No-Show Policy
 */
async function getActiveNoShowPolicyController(req, res) {
    const zoneId = req.query.zoneId ? parseInt(req.query.zoneId) : null;
    const result = await noShowPolicyService.getActiveNoShowPolicy(zoneId);
    return ResponseHelper.success(res, "Active no-show policy", result);
}

/*
 * Get No-Show Policy Statistics
 */
async function getNoShowPolicyStatisticsController(req, res) {
    const zoneId = req.query.zoneId ? parseInt(req.query.zoneId) : null;
    const result = await noShowPolicyService.getNoShowPolicyStatistics(zoneId);
    return ResponseHelper.success(res, "No-show policy statistics", result);
}


//!---------------------------------Reschedule Policy Management--------------------------------------->>

/*
 * Create Reschedule Policy
 */
async function createReschedulePolicyController(req, res) {
    const userId = req.user.id;
    const policyData = {
        ...req.body,
        createdBy: userId
    };
    const result = await reschedulePolicyService.createReschedulePolicy(policyData);
    return ResponseHelper.success(res, "Reschedule policy created successfully", result);
}

/*
 * Get Reschedule Policy by ID
 */
async function getReschedulePolicyByIdController(req, res) {
    const { id } = req.params;
    const result = await reschedulePolicyService.getReschedulePolicyById(id);
    return ResponseHelper.success(res, "Reschedule policy details", result);
}

/*
 * Get All Reschedule Policies
 */
async function getAllReschedulePoliciesController(req, res) {
    const filters = buildPolicyListFilters(req);
    const result = await reschedulePolicyService.getAllReschedulePolicies(filters);
    return ResponseHelper.success(res, "All reschedule policies", result);
}

/*
 * Update Reschedule Policy
 */
async function updateReschedulePolicyController(req, res) {
    const { id } = req.params;
    const userId = req.user.id;
    const result = await reschedulePolicyService.updateReschedulePolicy(id, req.body, userId);
    return ResponseHelper.success(res, "Reschedule policy updated successfully", result);
}

/*
 * Delete Reschedule Policy
 */
async function deleteReschedulePolicyController(req, res) {
    const { id } = req.params;
    const result = await reschedulePolicyService.deleteReschedulePolicy(id);
    return ResponseHelper.success(res, result.message, { policyId: result.policyId });
}

/*
 * Set Default Reschedule Policy
 */
async function setDefaultReschedulePolicyController(req, res) {
    const { id } = req.params;
    const userId = req.user.id;
    const result = await reschedulePolicyService.setDefaultReschedulePolicy(id, userId);
    return ResponseHelper.success(res, "Default reschedule policy set successfully", result);
}

/*
 * Toggle Reschedule Policy Status
 */
async function toggleReschedulePolicyStatusController(req, res) {
    const { id } = req.params;
    const userId = req.user.id;
    const result = await reschedulePolicyService.toggleReschedulePolicyStatus(id, userId);
    return ResponseHelper.success(res, "Reschedule policy status toggled successfully", result);
}

/*
 * Get Active Reschedule Policy
 */
async function getActiveReschedulePolicyController(req, res) {
    const zoneId = req.query.zoneId ? parseInt(req.query.zoneId) : null;
    const result = await reschedulePolicyService.getActiveReschedulePolicy(zoneId);
    return ResponseHelper.success(res, "Active reschedule policy", result);
}

/*
 * Get Reschedule Policy Statistics
 */
async function getReschedulePolicyStatisticsController(req, res) {
    const zoneId = req.query.zoneId ? parseInt(req.query.zoneId) : null;
    const result = await reschedulePolicyService.getReschedulePolicyStatistics(zoneId);
    return ResponseHelper.success(res, "Reschedule policy statistics", result);
}

/*
 * Get All Active Policies (cancellation, reschedule, no-show) in one call
 */
async function getActivePoliciesController(req, res) {
    const zoneId = req.query.zoneId ? parseInt(req.query.zoneId) : null;
    const result = await activePoliciesService.getActivePolicies(zoneId);
    return ResponseHelper.success(res, "Active policies", result);
}


//!----------------------------------------------------Add Countries,Cities,Zones && Zone Details--------------------------------------->>
/* 
 *  Add Countries
*/
async function addCountries(req, res) {
    const { name, shortName } = req.body;

    // Validate required fields
    if (!name || !shortName) {
        throw new ValidationError('Name and shortName are required fields');
    }

    let flagImg = null;
    if (req.file) {
        let tempImage = req.file.path;
        flagImg = tempImage.replace(/\\/g, "/");
    }

    const data = { ...req.body };
    // Keep shortName as it's required by the database model
    if (flagImg) {
        data.image = flagImg;
    }

    const result = await locationManagementService.addCountry(data);
    return ResponseHelper.success(res, "Country Added Successfully", result);
}

/*
   * Get Countries
*/
async function getCountries(req, res) {
    const getCountry = await locationManagementService.getCountries();
    return ResponseHelper.success(res, "All Countries fetched", getCountry);
}


/*
   * Add Cities
*/

async function addCities(req, res) {
    const { name, lat, lng, countryId } = req.body;
    const data = { ...req.body };
    const result = await locationManagementService.addCity(data);
    return ResponseHelper.success(res, "City Added Successfully", result);
}

/*
   * Get Cities
*/
async function getCities(req, res) {
    const getCities = await locationManagementService.getCities();
    return ResponseHelper.success(res, "All Cities Fetched", getCities);
}

/*
 * Get Cities by Country Id
*/
async function getCitiesByCountryId(req, res) {
    const { countryId } = req.params;
    const getCities = await dataService.getCitiesByCountryId(countryId);
    return ResponseHelper.success(res, "All Cities Fetched", getCities);
}

/*
 * Update Country
*/
async function updateCountry(req, res) {
    const { countryId } = req.params;
    const { name, shortName, status } = req.body;

    // Validate required field
    if (!countryId) {
        throw new ValidationError('Country ID is required');
    }

    let flagImg = null;
    if (req.file) {
        let tempImage = req.file.path;
        flagImg = tempImage.replace(/\\/g, "/");
    }

    const data = { ...req.body };
    // Keep shortName as it's required by the database model
    if (flagImg) {
        data.image = flagImg;
    }

    const result = await locationManagementService.updateCountry(countryId, data);
    return ResponseHelper.success(res, "Country Updated Successfully", result);
}

/*
 * Update City
*/
async function updateCity(req, res) {
    const { cityId } = req.params;
    const { name, lat, lng, countryId, status } = req.body;

    // Validate required field
    if (!cityId) {
        throw new ValidationError('City ID is required');
    }

    const data = { ...req.body };
    const result = await locationManagementService.updateCity(cityId, data);
    return ResponseHelper.success(res, "City Updated Successfully", result);
}

/*
 * Delete Country (Soft Delete)
*/
async function deleteCountry(req, res) {
    const { countryId } = req.params;

    // Validate required field
    if (!countryId) {
        throw new ValidationError('Country ID is required');
    }

    const result = await locationManagementService.deleteCountry(countryId);
    return ResponseHelper.success(res, "Country Deleted Successfully", result);
}

/*
 * Delete City (Soft Delete)
*/
async function deleteCity(req, res) {
    const { cityId } = req.params;

    // Validate required field
    if (!cityId) {
        throw new ValidationError('City ID is required');
    }

    const result = await locationManagementService.deleteCity(cityId);
    return ResponseHelper.success(res, "City Deleted Successfully", result);
}


/*
   * Add Zones
*/

async function addZones(req, res) {
    const { name, coordinates, cityId, zoneMinimumAmount, currencyUnitId, distanceUnitId, serviceCharge, zoneAdminComission } = req.body;

    const data = { ...req.body };

    if (data.coordinates) {
        data.coordinates = {
            type: 'Polygon',
            coordinates: data.coordinates
        };
    }

    if (!data.zoneAdminComission && !data.agentCommissionPercent) {
        data.agentCommissionPercent = 80;
        data.zoneAdminComission = 20;
    }

    applyAgentCommissionToZonePayload(data);

    if(!data.status){
        data.status=true
    }

    const zoneCreate = await zoneManagementService.addZone(data);
    return ResponseHelper.success(res, "Zone Added Successfully", zoneCreate);
}


/*
 * Add Zones by Postcodes
*/
async function addZonesByPostcodes(req, res) {
    console.log('=== Controller: addZonesByPostcodes ===');
    console.log('Request body:', JSON.stringify(redact(req.body), null, 2));
    console.log('Content-Type:', req.headers['content-type']);
    
    const zoneCreate = await postcodeZoneService.addZoneByPostcodes(req.body);
    return ResponseHelper.success(res, "Zone Added Successfully Using Postcodes", zoneCreate);
}

/*
 * Edit Zone by Postcodes (update zone; optionally send new postcodes to regenerate polygon)
 */
async function editZoneByPostcodes(req, res) {
    const { zoneId } = req.params;
    const updatedZone = await postcodeZoneService.editZoneByPostcodes(zoneId, req.body);
    return ResponseHelper.success(res, "Zone updated successfully", updatedZone);
}

/*
 * Validate if entered postcode is a valid London postcode
 */
async function validateLondonPostcode(req, res) {
    const { postcode } = req.body;
    const result = await postcodeZoneService.validateLondonPostcode(postcode);
    return ResponseHelper.success(res, "Postcode validation result", result);
}


/*
   * Get Zones
*/

async function getZones(req, res) {
    const shapedZones = await zoneManagementService.getZones();
    if (req.scopedZoneId) {
        // Zone staff: their own zone, and totals for it alone.
        const zones = shapedZones.zones.filter((z) => Number(z.id) === Number(req.scopedZoneId));
        Object.assign(shapedZones, {
            zones,
            totalZones: zones.length,
            totalCities: zones.length,
            totalShops: zones.reduce((sum, z) => sum + (z.shopCount || 0), 0),
        });
    }
    return ResponseHelper.success(res, "All Zones Fetched Successfully", shapedZones);
}

/*
 * Get Zone By ID
*/
async function getZoneById(req, res) {
    const { zoneId } = req.params;

    const columns = req.query.columns
        ? req.query.columns.split(',').map(column => column.trim()).filter(Boolean)
        : [];

    const zoneData = await zoneManagementService.getZoneById(zoneId, columns);
    return ResponseHelper.success(res, "Zone fetched successfully", zoneData);
}


/*
 * Update Zone
*/

async function updateZone(req, res) {
    const { zoneId } = req.params;

    const data = { ...req.body };

    // If postcodes are being updated, run duplicate check before saving
    if (data.postcodes !== undefined && data.postcodes !== null) {
        let postcodesArray = data.postcodes;
        if (typeof postcodesArray === 'string') {
            try { postcodesArray = JSON.parse(postcodesArray); } catch (e) {
                postcodesArray = postcodesArray.split(',').map(p => p.trim()).filter(Boolean);
            }
        }
        if (Array.isArray(postcodesArray) && postcodesArray.length > 0) {
            await postcodeZoneService.checkDuplicatePostcodes(postcodesArray, parseInt(zoneId));
        }
    }

    if (data.coordinates) {
        data.coordinates = {
            type: 'Polygon',
            coordinates: data.coordinates
        };
    }

    if (
        (data.zoneAdminComission === undefined || data.zoneAdminComission === null) &&
        (data.agentCommissionPercent === undefined || data.agentCommissionPercent === null)
    ) {
        data.agentCommissionPercent = 80;
        data.zoneAdminComission = 20;
    }

    applyAgentCommissionToZonePayload(data);

    const updateZone = await zoneManagementService.updateZone(zoneId, data);
    return ResponseHelper.success(res, "Zone Updated Successfully", updateZone);
}







/*
 * Delete Zone
*/
async function deleteZone(req, res) {
    const { zoneId } = req.query;

    if (!zoneId) {
        return ResponseHelper.validationError(res, "zoneId is required");
    }

    const result = await zoneManagementService.deleteZone(zoneId);
    return ResponseHelper.success(res, "Zone deleted successfully (soft delete)", result);
}


//!-----------------------Units Management--------------------//
async function getUnitsDistanceAndCurrency(req, res) {
        const { type } = req.query;
        const getUnits = await dataService.getUnitsDistanceAndCurrency(type);
        const message = type ? `Units of type '${type}' fetched successfully` : "All Units Fetched";
        return ResponseHelper.success(res, message, getUnits);
}
async function getAllUnits(req, res) {

        const getUnits = await dataService.getAllUnits();
        return ResponseHelper.success(res, "All Units Fetched", getUnits);

}
//!-----------------------Add Services,Categories and SubCategories --------------------//
/*

*  Add Services

*/
async function AddServices(req, res) {
    const { name, description } = req.body;

    let serviceImg = null;

    if (req.file) {
        let tempImage = req.file.path;
        serviceImg = tempImage.replace(/\\/g, "/");
    }

    const data = { ...req.body };
    if (serviceImg) {
        data.image = serviceImg;
    }

    const serviceCreate = await serviceManagementService.addService(data);
    return ResponseHelper.success(res, "Services Added Successfully", serviceCreate);
}


/*
*  Get All Services
*/
async function getAllServices(req, res) {

        const result = await serviceManagementService.getAllServices();
        console.log("🚀 ~ getAllServices ~ result:", result)
        return ResponseHelper.success(res, "All Services", result);

}


/*
  * Delete Services
*/
async function deleteServices(req, res) {
    const { serviceId } = req.params;
    const deleteService = await serviceManagementService.deleteService(serviceId);
    return ResponseHelper.success(res, "Service Deleted Successfully", deleteService);
}


/*
  * Edit Services
*/
async function editServices(req, res) {
    const { serviceId } = req.params;
    const { name, description, deleteImage } = req.body;

    let serviceImg = null;

    if (req.file) {
        let tempImage = req.file.path;
        serviceImg = tempImage.replace(/\\/g, "/");
    }

    const data = { ...req.body };
    
    // If deleteImage flag is true, explicitly set image to null
    if (deleteImage === 'true' || deleteImage === true) {
        data.image = null;
    } else if (serviceImg) {
        data.image = serviceImg;
    }

    const editService = await serviceManagementService.editService(serviceId, data);
    return ResponseHelper.success(res, "Service Edited Successfully", editService);
}


/*
  * Update Services Sort Order
*/
async function updateServicesSortOrder(req, res) {
    const { services } = req.body;
    const result = await serviceManagementService.updateServicesSortOrder(services);
    return ResponseHelper.success(res, "Services Sort Order Updated Successfully", result);
}

async function updateCategoriesSortOrder(req, res) {
    const { categories: items } = req.body;
    const result = await serviceManagementService.updateCategoriesSortOrder(items);
    return ResponseHelper.success(res, "Categories Sort Order Updated Successfully", result);
}

async function updateSubCategoriesSortOrder(req, res) {
    const { subCategories: items } = req.body;
    const result = await serviceManagementService.updateSubCategoriesSortOrder(items);
    return ResponseHelper.success(res, "Sub-categories Sort Order Updated Successfully", result);
}


/*
  * Add Categories
*/
async function AddCategories(req, res) {
    let CategoryImg = null;

    if (req.file) {
        let tempImage = req.file.path;
        CategoryImg = tempImage.replace(/\\/g, "/");
    }

    const data = { ...req.body };
    if (CategoryImg) {
        data.image = CategoryImg;
    }

    if (data.serviceId != null && data.serviceId !== '') {
        data.serviceId = Number(data.serviceId);
    }

    const category = await serviceManagementService.addCategory(data);
    return ResponseHelper.success(res, "Category Added Successfully", category);
}




/*
  * Get All Categories
*/
async function getCategories(req, res) {
        const { serviceId } = req.query;
        const getCategories = await serviceManagementService.getCategories({ serviceId });
        return ResponseHelper.success(res, "All Categories Fetched", getCategories);

}

/*
  * Edit Categories
*/
async function editCategories(req, res) {
    const { categoryId } = req.params;

    let CategoryImg = null;
    if (req.file) {
        let tempImage = req.file.path;
        CategoryImg = tempImage.replace(/\\/g, "/");
    }

    const data = { ...req.body };
    if (CategoryImg) {
        data.image = CategoryImg;
    }
    if (data.serviceId != null && data.serviceId !== '') {
        data.serviceId = Number(data.serviceId);
    }

    const editCategory = await serviceManagementService.editCategories(categoryId, data);
    return ResponseHelper.success(res, "Category Edited Successfully", editCategory);
}

/*
  * Delete Categories
*/
async function deleteCategories(req, res) {
    const { categoryId } = req.params;
    const deleteCategory = await serviceManagementService.deleteCategories(categoryId);
    return ResponseHelper.success(res, "Category Deleted Successfully", deleteCategory);
}


/*
  * Assign Services to Categories
*/
async function serviceCategoriesAssign(req, res) {
    const { serviceId, categoryId } = req.body;
    const result = await serviceManagementService.assignServiceToCategories(serviceId, categoryId);
    return ResponseHelper.success(res, "Service assigned to categories successfully.", { createData: result });
}

/*
  * Unassign Service From Categories
*/
async function unassignServiceFromCategories(req, res) {
    const { serviceId } = req.params;
    const { categoryIds } = req.body; // Optional: array of category IDs to unassign
    
    const result = await serviceManagementService.unassignServiceFromCategories(serviceId, categoryIds);
    return ResponseHelper.success(res, "Service unassigned from categories successfully", result);
}






/*
  * Add SubCategories
*/
async function addSubCategories(req, res) {
    const categoryData = req.body;
    const result = await serviceManagementService.addSubCategoriesWithBarcode(categoryData, generateBarcodeforSubCategories);
    return ResponseHelper.success(res, "SubCategories Added Successfully", result);
}


/*
  * Get SubCategories
*/
async function getSubcategories(req, res) {

        const getSubcategories = await serviceManagementService.getSubcategories();
        return ResponseHelper.success(res, "All SubCategories Fetched", getSubcategories);

}

/*
  * Edit SubCategories
*/

async function editSubCategories(req, res) {
    const { subCategoryId } = req.params;
    const { name, price } = req.body;
    const data = { ...req.body };
    const editSubCategory = await serviceManagementService.editSubcategories(subCategoryId, data);
    return ResponseHelper.success(res, "SubCategory Edited Successfully", editSubCategory);
}


/*
  * Delete SubCategories
*/
async function deleteSubCategories(req, res) {
    const { subCategoryId } = req.params;
    const deleteSubCategory = await serviceManagementService.deleteSubcategories(subCategoryId);
    return ResponseHelper.success(res, "SubCategory Deleted Successfully", deleteSubCategory);
}


//!-----------------------------------Driver && Vechicles------------------------------------------->>
/* 
 *  Add vehicle
*/

async function addVehicle(req, res) {
    let { title, baseRate, perUnitRate, weightCapacity, volumeCapacity } = req.body;
    
    const appUnitId = await currentAppUnitsId();
    const units = await unitsSymbolsAndRates(appUnitId);
    weightCapacity = convertToBaseUnits(weightCapacity, units.conversionRate.weight);
    volumeCapacity = convertToBaseUnits(volumeCapacity, units.conversionRate.length);
    
    let imagePath = "";
    if (req.file) {
        let tmpPath = req.file.path;
        imagePath = tmpPath.replace(/\\/g, "/");
    }
    
    const data = { ...req.body };
    
    if (data.weightCapacity) {
        data.weightCapacity = convertToBaseUnits(data.weightCapacity, units.conversionRate.weight);
    }
    if (data.volumeCapacity) {
        data.volumeCapacity = convertToBaseUnits(data.volumeCapacity, units.conversionRate.length);
    }
    if (imagePath) {
        data.image = imagePath;
    }
    
    const result = await vehicleManagementService.addVehicle(data);
    return ResponseHelper.success(res, "Vehicle added", result);
}

//!----------------------------------Cancel Booking Reasons---------------------------------//
/*
  *  Cancel Booking Reasons
*/
async function cancelBooking(req, res) {
    const { cancelReason } = req.body
    const reasonCreate = await reason.create({
        cancelReason
    })
    return ResponseHelper.success(res, "Reason Added", reasonCreate);

}


/*
  *  Get All Cancel Booking Reasons
*/

async function getCancelBookingReasons(req, res) {

        const getBooking = dataService.getCancelBookingReasons();
        return ResponseHelper.success(res, "All Cancel Booking reasons fetched", getBooking);

}

//!------------------------Admin Create Roles,Classicifations,Permissions-------------------------//
async function laundryRoles(req, res) {
    const { name, status } = req.body
    const roleCreation = await roles.create({
        name,
        status
    })

    return ResponseHelper.success(res, "Roles Added Successfully", roleCreation);

}




//!--------------------------------------------Add Machines-----------------------------------------------//
/*
  * Add Machines
*/

async function addMachines(req, res) {
    const { name } = req.body

    const findMachine = await machines.findOne({
        where: {
            name: name
        }
    })
    if (findMachine) {
        throw new customError("Machine Already Exists")
    }
    const createMachine = await machines.create({
        name,
        status: true
    })
    return ResponseHelper.success(res, "Machine Added", createMachine);

}


//!--------------------------------------------Reason Management-----------------------------------------------//
/*
  * Create Reason(s) - Supports single reason or array of reasons
  * Single: { "cancelReason": "reason text" }
  * Array: { "cancelReasons": ["reason1", "reason2", "reason3"] }
*/
async function createReason(req, res) {
    const result = await reasonService.createReason(req.body);
    
    // Handle array response (bulk create)
    if (result.created && Array.isArray(result.created)) {
        return ResponseHelper.success(res, result.message, result);
    }
    
    // Handle single reason response
    return ResponseHelper.success(res, "Reason Added Successfully", result);
}

/*
  * Get All Reasons
*/
async function getAllReasons(req, res) {
    const reasons = await reasonService.getAllReasons();
    return ResponseHelper.success(res, "Reasons Retrieved Successfully", reasons);
}

/*
  * Get Reason By ID
*/
async function getReasonById(req, res) {
    const { reasonId } = req.params;
    const reason = await reasonService.getReasonById(reasonId);
    return ResponseHelper.success(res, "Reason Retrieved Successfully", reason);
}

/*
  * Update Reason
*/
async function updateReason(req, res) {
    const { reasonId } = req.params;
    const updatedReason = await reasonService.updateReason(reasonId, req.body);
    return ResponseHelper.success(res, "Reason Updated Successfully", updatedReason);
}

/*
  * Delete Reason
*/
async function deleteReason(req, res) {
    const { reasonId } = req.params;
    await reasonService.deleteReason(reasonId);
    return ResponseHelper.success(res, "Reason Deleted Successfully", null);
}

//!--------------------------------------------Account Deletion Reasons-----------------------------------------------//
async function getAccountDeletionReasons(req, res) {
    const reasons = await accountDeletionReasonService.getAll();
    return ResponseHelper.success(res, 'Account deletion reasons retrieved successfully', reasons);
}

async function createAccountDeletionReason(req, res) {
    const created = await accountDeletionReasonService.create(req.body);
    return ResponseHelper.success(res, 'Account deletion reason created successfully', created);
}

async function updateAccountDeletionReason(req, res) {
    const { id } = req.params;
    const updated = await accountDeletionReasonService.update(id, req.body);
    return ResponseHelper.success(res, 'Account deletion reason updated successfully', updated);
}

async function deleteAccountDeletionReason(req, res) {
    const { id } = req.params;
    const result = await accountDeletionReasonService.delete(id);
    return ResponseHelper.success(res, result.message, null);
}

//!--------------------------------------------Add-On Services Management-----------------------------------------------//
async function createAddOnService(req, res) {
    const created = await addOnServicesService.createAddOnService(req.body);
    return ResponseHelper.success(res, "Add-on service created successfully", created);
}

async function getAllAddOnServices(req, res) {
    const rows = await addOnServicesService.getAllAddOnServices({
        addOnCategoryId: req.query.addOnCategoryId,
        activeOnly: req.query.activeOnly,
        zoneId: req.query.zoneId,
        subCategoryId: req.query.subCategoryId,
    });
    return ResponseHelper.success(res, "Add-on services retrieved successfully", rows);
}

async function getAddOnServiceById(req, res) {
    const { addOnServiceId } = req.params;
    const row = await addOnServicesService.getAddOnServiceById(addOnServiceId);
    return ResponseHelper.success(res, "Add-on service retrieved successfully", row);
}

async function updateAddOnService(req, res) {
    const { addOnServiceId } = req.params;
    const updated = await addOnServicesService.updateAddOnService(addOnServiceId, req.body);
    return ResponseHelper.success(res, "Add-on service updated successfully", updated);
}

async function updateAddOnServicesSortOrder(req, res) {
    const { addOnServices: items } = req.body;
    const result = await addOnServicesService.updateAddOnServicesSortOrder(items);
    return ResponseHelper.success(res, "Add-on services sort order updated successfully", result);
}

async function deleteAddOnService(req, res) {
    const { addOnServiceId } = req.params;
    await addOnServicesService.deleteAddOnService(addOnServiceId);
    return ResponseHelper.success(res, "Add-on service deleted successfully", null);
}

//!--------------------------------------------Add-On Categories Management-----------------------------------------------//
async function createAddOnCategory(req, res) {
    const created = await addOnCategoryService.createCategory(req.body);
    return ResponseHelper.success(res, "Add-on category created successfully", created);
}

async function getAllAddOnCategories(req, res) {
    const includeServices = req.query.includeServices !== 'false';
    const rows = await addOnCategoryService.getAllCategories({ includeServices });
    return ResponseHelper.success(res, "Add-on categories retrieved successfully", rows);
}

async function getAddOnCategoryById(req, res) {
    const { addOnCategoryId } = req.params;
    const row = await addOnCategoryService.getCategoryById(addOnCategoryId);
    return ResponseHelper.success(res, "Add-on category retrieved successfully", row);
}

async function updateAddOnCategory(req, res) {
    const { addOnCategoryId } = req.params;
    const updated = await addOnCategoryService.updateCategory(addOnCategoryId, req.body);
    return ResponseHelper.success(res, "Add-on category updated successfully", updated);
}

async function updateAddOnCategoriesSortOrder(req, res) {
    const { addOnCategories: items } = req.body;
    const result = await addOnCategoryService.updateCategoriesSortOrder(items);
    return ResponseHelper.success(res, "Add-on categories sort order updated successfully", result);
}

async function deleteAddOnCategory(req, res) {
    const { addOnCategoryId } = req.params;
    await addOnCategoryService.deleteCategory(addOnCategoryId);
    return ResponseHelper.success(res, "Add-on category deleted successfully", null);
}

//!--------------------------------------------Repair Catalog (dedicated, not wash add-ons)-------------------------//
async function getRepairGarments(req, res) {
    const rows = await repairCatalogService.listGarments();
    return ResponseHelper.success(res, "Repair garments retrieved successfully", rows);
}

async function createRepairGarment(req, res) {
    const created = await repairCatalogService.createGarment(req.body);
    return ResponseHelper.success(res, "Repair garment created successfully", created);
}

async function updateRepairGarment(req, res) {
    const { repairGarmentId } = req.params;
    const updated = await repairCatalogService.updateGarment(repairGarmentId, req.body);
    return ResponseHelper.success(res, "Repair garment updated successfully", updated);
}

async function deleteRepairGarment(req, res) {
    const { repairGarmentId } = req.params;
    const result = await repairCatalogService.deleteGarment(repairGarmentId);
    return ResponseHelper.success(res, result.message, null);
}

async function getRepairOptions(req, res) {
    const rows = await repairCatalogService.listOptions();
    return ResponseHelper.success(res, "Repair options retrieved successfully", rows);
}

async function createRepairOption(req, res) {
    const created = await repairCatalogService.createOption(req.body);
    return ResponseHelper.success(res, "Repair option created successfully", created);
}

async function updateRepairOption(req, res) {
    const { repairOptionId } = req.params;
    const updated = await repairCatalogService.updateOption(repairOptionId, req.body);
    return ResponseHelper.success(res, "Repair option updated successfully", updated);
}

async function deleteRepairOption(req, res) {
    const { repairOptionId } = req.params;
    const result = await repairCatalogService.deleteOption(repairOptionId);
    return ResponseHelper.success(res, result.message, null);
}

async function seedRepairCatalog(req, res) {
    const result = await repairCatalogService.seedDefaultsIfEmpty();
    return ResponseHelper.success(res, result.message, result);
}


//!-----------------------------Add Match Preferences-------------------------//
/*
  * Add Preference Types
*/
async function createPreferenceType(req, res) {
    const { name, parentPreferenceTypeId } = req.body

    const findPreferenceType = await preferenceTypes.findOne({
        where: {
            name: name,
            status: true
        }
    })

    if (findPreferenceType) {
        throw new customError('Preference Type Already Exists')
    }

    // If parentPreferenceTypeId provided, verify it exists
    if (parentPreferenceTypeId) {
        const parentExists = await preferenceTypes.findOne({
            where: { id: parentPreferenceTypeId, status: true }
        });
        if (!parentExists) {
            throw new customError('Parent Preference Type Not Found');
        }
    }

    const createPreferenceType = await preferenceTypes.create({
        name,
        status: true,
        parentPreferenceTypeId: parentPreferenceTypeId || null
    })

    return ResponseHelper.success(res, "Preference Type Added", { createPreferenceType });

}

/*
 * Edit Preference Type
*/
async function editPreferenceType(req, res) {
    const { preferenceTypeId } = req.params;
    const { name, parentPreferenceTypeId } = req.body;
    const editPreferenceType = await prefrencesServices.editPreferenceType(preferenceTypeId, name, parentPreferenceTypeId);
    return ResponseHelper.success(res, "Preference Type Edited", editPreferenceType);
}

/*
 * Delete Preference Type
*/
async function deletePreferenceTypeController(req, res) {
    const { preferenceTypeId } = req.params;
    const deletePreferenceType = await prefrencesServices.deletePreferenceType(preferenceTypeId);
    return ResponseHelper.success(res, "Preference Type Deleted", deletePreferenceType);
}

/*
  * Add Preference Values
*/
async function addPreferenceValues(req, res) {
    const { value, preferenceTypeId } = req.body;
    const result = await prefrencesServices.addPreferenceValues(value, preferenceTypeId);
    return ResponseHelper.success(res, `${result.count} Preference Value(s) Added`, { createdValues: result.createdValues });
}

/*
 * Edit Preference Values
*/
async function editPreferenceValuesController(req, res) {
    const { preferenceValueId } = req.params;
    const { value } = req.body;
    const editPreferenceValuesData = await prefrencesServices.editPreferenceValues(preferenceValueId, value);
    return ResponseHelper.success(res, "Preference Values Edited", editPreferenceValuesData);
}


/*
 * Delete Preference Values
*/
async function deletePreferenceValuesController(req, res) {
    const { preferenceValueId } = req.params;
    const deletePreferenceValuesData = await prefrencesServices.deletePreferenceValues(preferenceValueId);
    return ResponseHelper.success(res, "Preference Values Deleted", deletePreferenceValuesData);
}

/*
  * Add Service With Preferences
*/
async function addServiceWithPreferences(req, res) {
    const { serviceId, preferenceTypeId } = req.body;
    const result = await prefrencesServices.addServiceWithPreferences(serviceId, preferenceTypeId);
    return ResponseHelper.success(res, `${result.count} Service(s) mapped to Preference`, { createdMappings: result.createdMappings });
}


/*
  * Get Preference Types
*/
async function getPreferenceTypes(req, res) {
        const getPreferenceTypes = await dataService.getPreferenceTypes();
        return ResponseHelper.success(res, "All Preference Types Fetched", getPreferenceTypes);
    
}


/*
  * Get Preferences And Services Data
*/
async function servicesAndPreferencesData(req,res) {
    const {serviceId}=req.params
    const getData=await serviceManagementService.getAllPreferenceTypesAndServiceDetails(serviceId)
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
    return ResponseHelper.success(res,"All Preferences and Services Data Fetched",getData)
    
}



/*
  * UnAssign Service From Preferences
*/
async function unAssignServiceFromPreferences(req, res) {
    const { serviceId } = req.params;
    const result = await prefrencesServices.unAssignServiceFromPreferences(serviceId);
    return ResponseHelper.success(res, "Service Unassigned From Preferences", result);
}

//!------------------------On Hold Options-------------------//

/*
  * Add On Hold Options
*/
async function onHoldOptions(req, res) {
    const { option } = req.body

    const optionValues = option.map(item => item.option);
    console.log("🚀 ~ onHoldOptions ~ optionValues:", optionValues)

    const optionFind = await onHoldOption.findAll({
        where: {
            option: optionValues
        }
    })
    console.log("🚀 ~ onHoldOptions ~ optionFind:", optionFind)

    if (optionFind.length > 0) {
        throw new customError('Some Options Already Exists')
    }

    const optionsCreate = await onHoldOption.bulkCreate(
        option.map(opt => ({
            option: opt.option,
            status: true
        }))
    );

    return ResponseHelper.success(res, "on Hold Options Created", optionsCreate);


}


/*
  * Get On Hold Options
*/

async function getOnHoldOptions(req, res) {

        const getOptions = await dataService.getOnHoldOptions();
        return ResponseHelper.success(res, "All on Hold Options Fetched", getOptions);

}




/*
  * Add On Hold Customer Options
*/
async function customerOnHoldOptions(req, res) {
    const { option, onHoldOptionId } = req.body

    const optionValues = option.map(item => item.option);

    const optionFind = await onHoldCustomerOption.findAll({
        where: {
            option: optionValues
        }
    })
    console.log("🚀 ~ customerOnHoldOptions ~ optionFind:", optionFind)

    if (optionFind.length > 0) {
        throw new customError('Some Options Already Exists')
    }

    const optionsCreate = await onHoldCustomerOption.bulkCreate(
        option.map(opt => ({
            title: opt.title,
            option: opt.option,
            conformationText: opt.confirmationText,
            notConfirmText: opt.notConfirmText,
            onHoldOptionId: opt.onHoldOptionId,
            status: true
        }))
    )


    return ResponseHelper.success(res, "Customer Hold Option", optionsCreate);
}


/*
  * Get On Hold Customer Options
*/
async function getOnHoldCustomerOptions(req, res) {

        const optionsFound = dataService.getOnHoldCustomerOptions();
        return ResponseHelper.success(res, "All Options Fetched", optionsFound);

}

/*
  * Get All On Hold Bookings
*/
/**
 * Admin: change which invoice line an on-hold item is about, which piece of it
 * (targetPieceNo), and which partial add-ons go with the returned piece. Only before the
 * shop has dealt with the item.
 */
async function setOnHoldLine(req, res) {
    const onHoldId = Number(req.params.onHoldId);
    const hold = Number.isInteger(onHoldId) ? await OnHoldConfirmation.findByPk(onHoldId) : null;
    if (!hold) throw new NotFoundError('On-hold item not found');
    const lineTargets = require('../../services/Agent/onHoldLineTargetService');
    try {
        await lineTargets.setHoldTarget(hold, req.body || {}, 'admin');
    } catch (err) {
        if (err.code) throw new ValidationError(err.message);
        throw err;
    }
    const [row] = await lineTargets.attachLineInfo(hold.bookingId, [hold.get({ plain: true })]);
    return ResponseHelper.success(res, 'On-hold line updated', { onHold: row });
}

/*
 * Office: what can still go on hold on an order (every invoice line, its pieces and how
 * many are already on hold). GET /admin/onHoldCandidates/:bookingId
 */
async function onHoldCandidates(req, res) {
    const bookingId = Number(req.params.bookingId);
    if (!Number.isInteger(bookingId) || bookingId <= 0) throw new ValidationError('bookingId is required');
    const order = await booking.findByPk(bookingId, { attributes: ['id', 'bookingStatusId'] });
    if (!order) throw new NotFoundError('Order not found');
    const { ADMIN_STATUSES } = require('../../services/Agent/onHoldCreateService');
    const lineTargets = require('../../services/Agent/onHoldLineTargetService');
    const byKey = await lineTargets.loadLineOptions(bookingId);
    const holds = await OnHoldConfirmation.findAll({ where: { bookingId, deleted: false } });
    const claimed = lineTargets.claimedByOption(holds);
    const heldPieces = lineTargets.heldPiecesByOption(holds);
    // Holds from older apps name no line: they still take pieces of the item.
    const unlinked = new Map();
    holds.forEach((h) => {
        if (h.targetServiceRowId) return;
        const key = `${Number(h.serviceId)}:${Number(h.subCategoryId)}`;
        unlinked.set(key, (unlinked.get(key) || 0) + (Number(h.noOfItems) || 1));
    });
    const serviceIds = [...new Set([...byKey.values()].flat().map((o) => o.serviceId))];
    const names = new Map(
        (serviceIds.length
            ? await service.findAll({ where: { id: serviceIds }, attributes: ['id', 'name'], paranoid: false })
            : []
        ).map((s) => [Number(s.id), s.name])
    );
    const items = [];
    for (const [key, options] of byKey) {
        const first = options[0];
        const total = options.reduce((s, o) => s + (Number(o.items) || 0), 0);
        const onHold = options.reduce((s, o) => s + (claimed.get(o.optionId) || 0), 0) + (unlinked.get(key) || 0);
        items.push({
            key,
            serviceId: first.serviceId,
            subCategoryId: first.subCategoryId,
            serviceName: names.get(first.serviceId) || null,
            itemName: first.itemName,
            pieces: total,
            onHold,
            free: Math.max(0, total - onHold),
            lines: options.map((o) => ({
                optionId: o.optionId,
                label: o.label,
                targetServiceRowId: o.targetServiceRowId,
                targetLineNum: o.targetLineNum,
                items: o.items,
                unitPrice: o.unitPrice,
                addOns: o.addOns,
                repairItems: o.repairItems,
                pieces: o.pieces,
                piecesKnown: o.piecesKnown,
                pieceAddressable: o.pieceAddressable,
                itemPieceFrom: o.itemPieceFrom,
                onHold: claimed.get(o.optionId) || 0,
                heldPieceNos: [...(heldPieces.get(o.optionId) || [])].sort((x, y) => x - y),
            })),
        });
    }
    return ResponseHelper.success(res, 'On-hold candidates', {
        bookingStatusId: Number(order.bookingStatusId),
        canAdd: ADMIN_STATUSES.includes(Number(order.bookingStatusId)),
        items,
    });
}

/*
 * Office puts more items on hold (multipart). records: JSON array like the shop app's,
 * each may carry photoIndex (index into the onHoldImg files); a photo is optional here.
 */
async function addOnHoldItems(req, res) {
    let records;
    try {
        records = JSON.parse(req.body?.records || '[]');
    } catch (e) {
        throw new ValidationError('records must be valid JSON');
    }
    const files = req.files?.onHoldImg || [];
    const photos = (Array.isArray(records) ? records : []).map((r) => {
        const i = r?.photoIndex;
        if (i == null || i === '') return null;
        const f = files[Number(i)];
        if (!f) throw new ValidationError('A photo is missing for an on-hold item');
        return f.path.replace(/\\/g, '/');
    });
    const { createHolds } = require('../../services/Agent/onHoldCreateService');
    const out = await createHolds({ records, photos, chosenBy: 'admin' });
    return ResponseHelper.success(res, `${out.createdIds.length} item(s) put on hold`, {
        bookingId: out.bookingId,
        onHoldIds: out.createdIds,
    });
}

/*
 * Office takes an item off hold (put on by mistake, or no longer needed) while the shop
 * has not dealt with it yet. Body: { bookingId, onHoldId }.
 */
async function withdrawOnHold(req, res) {
    const result = await require('../../services/Agent/onHoldWithdrawService').withdraw({
        bookingId: req.body?.bookingId,
        onHoldId: req.body?.onHoldId,
        actorUserId: req.user?.id ?? null,
        byAdmin: true,
    });
    return ResponseHelper.success(res, 'Item taken off hold', result);
}

async function getOnHoldBookings(req, res) {
    const page = clampPage(req.query.page);
    const limit = clampListLimit(req.query.limit, 25);
    const filters = buildOrderListFilters(req);
    const outObj = await orderService.getOnHoldBookings(page, limit, filters);
    return ResponseHelper.success(res, "All on hold bookings fetched", outObj);
}

//!===================================================Recurring functions=======================================//
let responsefunc = (status, message, data, error) => {
    return {
        status: `${status}`,
        message: `${message}`,
        data: data,
        error: `${error}`
    }
}

// Helper function for optimized booking queries
async function getOptimizedBookings(whereClause, page = 1, limit = 50) {
    const offset = (page - 1) * limit;

    // Get total count
    const totalCount = await booking.count({ where: whereClause });

    // Get bookings with optimized includes
    const bookings = await booking.findAll({
        where: whereClause,
        include: [
            {
                model: customerSelectedService,
                attributes: ['id', 'date', 'time', 'items', 'serviceId', 'categoryPrice'],
                include: [
                    {
                        model: service,
                        attributes: ['id', 'name', 'status']
                    },
                    {
                        model: categories,
                        attributes: ['id', 'name']
                    }
                ]
            },
            {
                model: OnHoldConfirmation,
                required: false,
                attributes: ['onHoldImg', 'noOfItems', 'description', 'bookingId']
            },
            {
                model: addressDb,
                as: 'laundryShop',
                include: {
                    model: bussinessInformation,
                    attributes: ['shopName']
                },
                attributes: ['id']
            },
            {
                model: bookingStatus,
                attributes: ['title', 'description']
            }
        ],
        order: [['id', 'DESC']],
        limit: limit,
        offset: offset,
        attributes: {
            exclude: ['updatedAt', 'categoryId', 'serviceId', 'subCategoryId', 'vehicleTypeId']
        },
        logging: false,
        benchmark: false
    });

    // Calculate pagination info
    const totalPages = Math.ceil(totalCount / limit);
    const hasNextPage = page < totalPages;
    const hasPrevPage = page > 1;

    return {
        bookings,
        totalCount,
        pagination: {
            currentPage: page,
            totalPages: totalPages,
            totalRecords: totalCount,
            recordsPerPage: limit,
            hasNextPage: hasNextPage,
            hasPrevPage: hasPrevPage
        }
    };
}

function generateBarcodeforSubCategories(name, price, fileName) {
    const canvas = createCanvas(800, 300); // Wider + taller canvas
    const barcodeData = `${name.replace(/\s/g, '')}-${price}`;

    JsBarcode(canvas, barcodeData, {
        format: "CODE128",
        width: 3,
        height: 200,
        displayValue: false,
        fontSize: 20,
        margin: 20,
    });

    const buffer = canvas.toBuffer("image/png");

    const dirPath = path.join(__dirname, "..", "..", "Public", "BarCodeImages");
    if (!fs.existsSync(dirPath)) {
        fs.mkdirSync(dirPath, { recursive: true });
    }

    const filePath = path.join(dirPath, fileName);
    fs.writeFileSync(filePath, buffer);

    return `Public/BarCodeImages/${fileName}`;
}


function calculateZoneRadius(polygon) {
    if (!polygon || !polygon.coordinates || !polygon.coordinates[0]) return 0;

    const points = polygon.coordinates[0].map(([lng, lat]) => ({ latitude: lat, longitude: lng }));

    const center = geolib.getCenter(points);
    const maxDistance = Math.max(...points.map(point => geolib.getDistance(center, point))); // in meters

    return (maxDistance / 1000).toFixed(2); // return km
}

//!----------------------------------Support Contact Config-----------------------------------------//

async function getSupportContact(req, res) {
    // Admin panel (no audience) → raw config for editing.
    // Apps pass audience=agent|customer (± zoneId) → resolved dial number.
    const audienceRaw = (req.query.audience || req.body?.audience || '')
        .toString()
        .toLowerCase()
        .trim();
    const zoneId = req.query.zoneId ?? req.body?.zoneId ?? null;

    if (audienceRaw === 'agent' || audienceRaw === 'customer') {
        const data = await supportContactService.getResolvedSupportContact({
            audience: audienceRaw,
            zoneId,
        });
        return ResponseHelper.success(res, 'Support contact retrieved successfully', data);
    }

    const data = await supportContactService.getSupportContact();
    return ResponseHelper.success(res, 'Support contact retrieved successfully', data);
}

async function updateSupportContact(req, res) {
    const data = await supportContactService.updateSupportContact(req.body);
    return ResponseHelper.success(res, 'Support contact updated successfully', data);
}

//!----------------------------------Platform Operational Hours-----------------------------------------//

async function getPlatformOperationalHours(req, res) {
    const countryId = req.query.countryId ?? req.body?.countryId;
    const data = await platformOperationalHoursService.getAll(countryId);
    return ResponseHelper.success(
        res,
        'Platform operational hours retrieved successfully',
        data
    );
}

async function updatePlatformOperationalHours(req, res) {
    const data = await platformOperationalHoursService.updateAll(req.body);
    return ResponseHelper.success(
        res,
        'Platform operational hours updated successfully',
        data
    );
}

//!----------------------------------Admin manual shop assign (expired unassigned)-----------------------------------------//

async function getBookingAssignableShops(req, res) {
    const { bookingId } = req.params;
    const data = await adminBookingAssignService.getAssignableShops(bookingId);
    return ResponseHelper.success(res, 'Assignable shops fetched', data);
}

async function assignBookingToShop(req, res) {
    const { bookingId } = req.params;
    const { laundryShopId } = req.body;
    if (!laundryShopId) {
        throw new ValidationError('laundryShopId is required');
    }
    const data = await adminBookingAssignService.assignBookingToShop(
        bookingId,
        laundryShopId,
        { actedByUserId: req.user?.id }
    );
    return ResponseHelper.success(res, 'Order assigned to shop successfully', data);
}

//!----------------------------------FAQ Management-----------------------------------------//

/**
 * Create new FAQ
 */
async function createFAQ(req, res) {
    try {
        const faq = await faqService.createFAQ(req.body);
        return ResponseHelper.success(res, faq, "FAQ created successfully", 201);
    } catch (error) {
        return ResponseHelper.error(res, error);
    }
}

/**
 * Get all FAQs
 */
async function getAllFAQs(req, res) {
    try {
        const { status, audience } = req.query;
        const filters = status !== undefined ? { status: status === 'true' } : {};
        // The customer app and the website ask without an audience: they get the customer
        // questions, never the ones written for shops and drivers. The admin page asks "any".
        filters.audience = audience || 'customer';
        const faqs = await faqService.getAllFAQs(filters);
        return ResponseHelper.success(res, faqs, "FAQs retrieved successfully");
    } catch (error) {
        return ResponseHelper.error(res, error);
    }
}

/**
 * Get FAQ by ID
 */
async function getFAQById(req, res) {
    try {
        const { faqId } = req.params;
        const faq = await faqService.getFAQById(faqId);
        return ResponseHelper.success(res, faq, "FAQ retrieved successfully");
    } catch (error) {
        return ResponseHelper.error(res, error);
    }
}

/**
 * Update FAQ
 */
async function updateFAQ(req, res) {
    try {
        const { faqId } = req.params;
        const faq = await faqService.updateFAQ(faqId, req.body);
        return ResponseHelper.success(res, faq, "FAQ updated successfully");
    } catch (error) {
        return ResponseHelper.error(res, error);
    }
}

/**
 * Delete FAQ
 */
async function deleteFAQ(req, res) {
    try {
        const { faqId } = req.params;
        const result = await faqService.deleteFAQ(faqId);
        return ResponseHelper.success(res, result, "FAQ deleted successfully");
    } catch (error) {
        return ResponseHelper.error(res, error);
    }
}

/**
 * Toggle FAQ status
 */
async function toggleFAQStatus(req, res) {
    try {
        const { faqId } = req.params;
        const faq = await faqService.toggleFAQStatus(faqId);
        return ResponseHelper.success(res, faq, "FAQ status toggled successfully");
    } catch (error) {
        return ResponseHelper.error(res, error);
    }
}

//!----------------------------------Blog Management-----------------------------------------//

/**
 * Create new Blog
 */
async function createBlog(req, res) {
    try {
        // Handle single image
        let imagePath = null;
        if (req.files && req.files.image && req.files.image[0]) {
            imagePath = `Public/BlogImages/${req.files.image[0].filename}`;
        } else if (req.file) {
            // Fallback for single file upload
            imagePath = `Public/BlogImages/${req.file.filename}`;
        }

        // Handle multiple description images
        let descriptionImages = [];
        if (req.files && req.files.descriptionImages && Array.isArray(req.files.descriptionImages)) {
            descriptionImages = req.files.descriptionImages.map(file => `Public/BlogImages/${file.filename}`);
        }

        const blogData = {
            ...req.body,
            image: imagePath,
            descriptionImages: descriptionImages
        };
        const blog = await blogService.createBlog(blogData);
        return ResponseHelper.success(res, blog, "Blog created successfully", 201);
    } catch (error) {
        return ResponseHelper.error(res, error);
    }
}

/**
 * Get all Blogs
 */
async function getAllBlogs(req, res) {
    try {
        const { status } = req.query;
        const filters = status !== undefined ? { status: status === 'true' } : {};
        const blogs = await blogService.getAllBlogs(filters);
        return ResponseHelper.success(res, blogs, "Blogs retrieved successfully");
    } catch (error) {
        return ResponseHelper.error(res, error);
    }
}

/**
 * Get Blog by ID
 */
async function getBlogById(req, res) {
    try {
        const { blogId } = req.params;
        const blog = await blogService.getBlogById(blogId);
        return ResponseHelper.success(res, blog, "Blog retrieved successfully");
    } catch (error) {
        return ResponseHelper.error(res, error);
    }
}

/**
 * Update Blog
 */
async function updateBlog(req, res) {
    try {
        const { blogId } = req.params;
        
        // Handle single image
        let imagePath = undefined;
        if (req.files && req.files.image && req.files.image[0]) {
            imagePath = `Public/BlogImages/${req.files.image[0].filename}`;
        } else if (req.file) {
            // Fallback for single file upload
            imagePath = `Public/BlogImages/${req.file.filename}`;
        }

        // Handle multiple description images
        let descriptionImages = undefined;
        if (req.files && req.files.descriptionImages && Array.isArray(req.files.descriptionImages)) {
            descriptionImages = req.files.descriptionImages.map(file => `Public/BlogImages/${file.filename}`);
        }

        const blogData = {
            ...req.body,
            image: imagePath,
            descriptionImages: descriptionImages
        };
        const blog = await blogService.updateBlog(blogId, blogData);
        return ResponseHelper.success(res, blog, "Blog updated successfully");
    } catch (error) {
        return ResponseHelper.error(res, error);
    }
}

/**
 * Delete Blog
 */
async function deleteBlog(req, res) {
    try {
        const { blogId } = req.params;
        const result = await blogService.deleteBlog(blogId);
        return ResponseHelper.success(res, result, "Blog deleted successfully");
    } catch (error) {
        return ResponseHelper.error(res, error);
    }
}

/**
 * Toggle Blog status
 */
async function toggleBlogStatus(req, res) {
    try {
        const { blogId } = req.params;
        const blog = await blogService.toggleBlogStatus(blogId);
        return ResponseHelper.success(res, blog, "Blog status toggled successfully");
    } catch (error) {
        return ResponseHelper.error(res, error);
    }
}


//!-------------Order Status----------------//
async function getAllOrderStatuses(req, res) {
    const result = await customerOrderService.allOrderStatus();
    return ResponseHelper.success(res, result.message, result.data);
}

//!-------------------Exports----------------//
module.exports = {
    //!-------------Admin Dashboard--------//
    adminDashboard,
    //-------------Vehicles--------//
    addVehicle,
    //!-------------Countries,Cities--------//
    addCountries,
    getCountries,
    updateCountry,
    deleteCountry,
    addCities,
    getCities,
    getCitiesByCountryId,
    updateCity,
    deleteCity,
    getCountries,
    //!-------------Add Zones--------//
    addZones,
    addZonesByPostcodes,
    editZoneByPostcodes,
    validateLondonPostcode,
    getZones,
    getZoneById,
    deleteZone,
    updateZone,
    //!-------------Units--------//
    getUnitsDistanceAndCurrency,
    //!-------------Categories,SubCategories--------//
    AddCategories,
    addSubCategories,
    getCategories,
    getSubcategories,
    serviceCategoriesAssign,
    unassignServiceFromCategories,
    editSubCategories,
    editCategories,
    deleteCategories,
    deleteSubCategories,
    //!-------------Services--------//
    getAllServices,
    AddServices,
    deleteServices,
    editServices,
    updateServicesSortOrder,
    updateCategoriesSortOrder,
    updateSubCategoriesSortOrder,
    //!-------------Units--------//
    getUnitsDistanceAndCurrency,
    getAllUnits,
    //!-------------Cancel Booking--------//
    cancelBooking,
    getCancelBookingReasons,
    //!-------------Laundry Roles--------//
    laundryRoles,
    //!-------------Machinery--------//
    addMachines,
    //!-------------Reason Management--------//
    createReason,
    getAllReasons,
    getAccountDeletionReasons,
    createAccountDeletionReason,
    updateAccountDeletionReason,
    deleteAccountDeletionReason,
    getReasonById,
    updateReason,
    deleteReason,
    //!------------Add-On Services-----------//
    createAddOnService,
    getAllAddOnServices,
    getAddOnServiceById,
    updateAddOnService,
    updateAddOnServicesSortOrder,
    deleteAddOnService,
    createAddOnCategory,
    getAllAddOnCategories,
    getAddOnCategoryById,
    updateAddOnCategory,
    updateAddOnCategoriesSortOrder,
    deleteAddOnCategory,
    //!------------Repair Catalog (dedicated)-----------//
    getRepairGarments,
    createRepairGarment,
    updateRepairGarment,
    deleteRepairGarment,
    getRepairOptions,
    createRepairOption,
    updateRepairOption,
    deleteRepairOption,
    seedRepairCatalog,
    //!------------Account Preferences-----------//
    editPreferenceType,
    deletePreferenceTypeController,
    createPreferenceType,
    addPreferenceValues,
    editPreferenceValuesController,
    deletePreferenceValuesController,
    addServiceWithPreferences,
    getPreferenceTypes,
    servicesAndPreferencesData,
    unAssignServiceFromPreferences,
    //!--------on Hold Option------------//
    onHoldOptions,
    customerOnHoldOptions,
    getOnHoldCustomerOptions,
    getOnHoldOptions,
    getOnHoldBookings,
    setOnHoldLine,
    onHoldCandidates,
    addOnHoldItems,
    withdrawOnHold,
    //!------------Customer Management-------//
    getAllCustomers,
    customerCount,
    specificCustomerDetails,
    updateCustomer,
    addCustomer,
    deleteCustomer,
    //!-----------Driver Management----------//
    countTotalDrivers,
    allDriverMiniDetails,
    driverStatusChange,
    specificdriverDetail,
    updateDriver,
    getDriverCapabilities,
    putDriverCapabilities,
    deleteDriver,
    addDriverByLaundryShop,
    //!----------Order Management------------//
    ordersCount,
    allOrderDetails,
    pendingOrders,
    allCancelOrders,
    completeOrders,
    editOrder,
    getOrderForEdit,
    updateOrderRecurringPlan,
    listCustomerRecurringPlansAdmin,
    updateCustomerRecurringPlanAdmin,
    getServiceDetailWithBookingSelection,
    deleteOrder,
    updateInvoice,
    //!----------Service Management---------//
    getAdminServicesWithCategories,
    addServiceTypes,
    getSubCategories,
    addServiceItems,
    getServicesAndCategoriesForOrderEdit,
    //!----------Employee Management---------//
    getAdminEmployess,
    addEmployee,
    updateEmployee,
    changeEmployeeStatus,
    getAdminEmployeeDetail,
    updateAdminEmployee,
    deleteAdminEmployee,
    addAgentEmployee,
    updateAgentEmployee,
    changeAgentEmployeeStatus,
    getAllAgentEmployees,
    deleteAgentEmployee,
    //!----------Agent Registration Management---------//
    getPendingAgents,
    getAgentRegistration,
    getShopVisits,
    getShopVisit,
    createShopVisit,
    getRejectedAgents,
    updateAgentApproval,
    registerAgent,
    addAgentBusinessInfo,
    addAgentServices,
    updateAgentWorkingHours,
    getAgentCompleteInfo,
    addAgentAddress,
    editAgentAddress,
    getAgentAddress,
    getShopAddress,
    //!----------Add,Roles,Permissions && Features ---------//
    addRole,
    updateRoles,
    getAllRoles,
    addClassifiedAs,
    getClassifiedAs,
    addfeatures,
    getFeatures,
    deleteFeature,
    //!------------Shop Management-----------//
    getShopInformation,
    shopsData,
    singleShopData,
    updateLaundryShop,
    deleteShop,
    getShopEmployees,
    getAllEmployeesWithShopInfo,
    //!------------Cancellation Policy Management-----------//
    createCancellationPolicyController,
    getCancellationPolicyByIdController,
    getAllCancellationPoliciesController,
    updateCancellationPolicyController,
    deleteCancellationPolicyController,
    setDefaultCancellationPolicyController,
    toggleCancellationPolicyStatusController,
    getActiveCancellationPolicyController,
    getCancellationPolicyStatisticsController,
    //!-------------No-Show Policy--------//
    createNoShowPolicyController,
    getNoShowPolicyByIdController,
    getAllNoShowPoliciesController,
    updateNoShowPolicyController,
    deleteNoShowPolicyController,
    setDefaultNoShowPolicyController,
    toggleNoShowPolicyStatusController,
    getActiveNoShowPolicyController,
    getNoShowPolicyStatisticsController,
    //!-------------Reschedule Policy Management--------//
    createReschedulePolicyController,
    getReschedulePolicyByIdController,
    getAllReschedulePoliciesController,
    updateReschedulePolicyController,
    deleteReschedulePolicyController,
    setDefaultReschedulePolicyController,
    toggleReschedulePolicyStatusController,
    getActiveReschedulePolicyController,
    getReschedulePolicyStatisticsController,
    getActivePoliciesController,
    //!-------------Support contact config--------//
    getSupportContact,
    updateSupportContact,
    getPlatformOperationalHours,
    updatePlatformOperationalHours,
    getBookingAssignableShops,
    assignBookingToShop,
    getShopAssignmentPolicy,
    updateShopAssignmentPolicy,
    //!-------------FAQ Management--------//
    createFAQ,
    getAllFAQs,
    getFAQById,
    updateFAQ,
    deleteFAQ,
    toggleFAQStatus,
    //!-------------Blog Management--------//
    createBlog,
    getAllBlogs,
    getBlogById,
    updateBlog,
    deleteBlog,
    toggleBlogStatus,
    //!-------------Order Status----------------//
    getAllOrderStatuses,
    //!-------------Block / Unblock Users--------//
    blockUser,
    unblockUser,
    getUserBlockStatus,
}