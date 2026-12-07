'use strict';

const ResponseHelper = require('../utils/responseHelper');
const recurringTipService = require('../services/Customer/recurringTipService');

/** The service says, per order, what happened (updated / skipped and why). */
function tipMessage(result) {
    return result.message || 'Tip updated.';
}

function num(v) {
    return v !== undefined && v !== null && v !== '' ? Number(v) : null;
}

/** Customer: POST /customer/recurringPlan/tip  { planId | bookingId, amount } (0 = no tip) */
exports.customerSetTip = async (req, res) => {
    const { planId, bookingId, amount } = req.body || {};
    const result = await recurringTipService.setRecurringPlanTip({
        planId: num(planId),
        bookingId: num(bookingId),
        customerId: req.user.id,
        amount,
        actor: 'customer',
    });
    return ResponseHelper.success(res, tipMessage(result), result);
};

/** Admin: POST /admin/orders/:orderId/recurringPlan/tip  { amount } */
exports.adminSetTipForOrder = async (req, res) => {
    const result = await recurringTipService.setRecurringPlanTip({
        bookingId: Number(req.params.orderId),
        amount: (req.body || {}).amount,
        actor: 'admin',
    });
    return ResponseHelper.success(res, tipMessage(result), result);
};

/** Admin: POST /admin/customers/:customerId/recurringPlans/:planId/tip  { amount } */
exports.adminSetTipForPlan = async (req, res) => {
    const result = await recurringTipService.setRecurringPlanTip({
        planId: Number(req.params.planId),
        customerId: Number(req.params.customerId),
        amount: (req.body || {}).amount,
        actor: 'admin',
    });
    return ResponseHelper.success(res, tipMessage(result), result);
};

/** Admin: GET /admin/orders/:orderId/recurringSeries */
exports.adminSeriesForOrder = async (req, res) => {
    const series = await recurringTipService.getRecurringSeries({ bookingId: Number(req.params.orderId) });
    return ResponseHelper.success(res, series ? 'Recurring series' : 'Not a recurring order', { series });
};

/** Customer: GET /customer/bookings/:bookingId/recurringSeries — every order of the series. */
exports.customerSeries = async (req, res) => {
    const series = await recurringTipService.getRecurringSeries({
        bookingId: Number(req.params.bookingId),
        customerId: req.user.id,
    });
    return ResponseHelper.success(res, series ? 'Recurring series' : 'Not a recurring order', { series });
};
