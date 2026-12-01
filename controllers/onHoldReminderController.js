'use strict';

const ResponseHelper = require('../utils/responseHelper');
const svc = require('../services/onHoldReminderService');
const { resolveActorUserId } = require('../utils/shopAgentContext');
const { ValidationError } = require('../middlewares/universalErrorHandler');

/** Shop app: GET /agent/bookings/:bookingId/on-hold/reminder */
exports.agentState = async (req, res) => {
    const data = await svc.reminderState(Number(req.params.bookingId));
    return ResponseHelper.success(res, 'On-hold reminder status', data);
};

/** Shop app: POST /agent/bookings/:bookingId/on-hold/remind */
exports.agentRemind = async (req, res) => {
    const data = await svc.sendManualReminder(Number(req.params.bookingId), {
        sentBy: 'shop',
        actorUserId: resolveActorUserId(req.user),
    });
    return ResponseHelper.success(res, 'Reminder sent to the customer', data);
};

/** Admin: GET /admin/orders/:orderId/on-hold/reminder */
exports.adminState = async (req, res) => {
    const data = await svc.reminderState(Number(req.params.orderId));
    return ResponseHelper.success(res, 'On-hold reminder status', data);
};

/** Admin: POST /admin/orders/:orderId/on-hold/remind */
exports.adminRemind = async (req, res) => {
    const data = await svc.sendManualReminder(Number(req.params.orderId), {
        sentBy: 'admin',
        actorUserId: req.user?.id || null,
    });
    return ResponseHelper.success(res, 'Reminder sent to the customer', data);
};

/** Admin: GET /admin/shops/business/:businessId/on-hold-reminder */
exports.adminShopSetting = async (req, res) => {
    const data = await svc.getShopAutoReminder(Number(req.params.businessId));
    return ResponseHelper.success(res, 'On-hold reminder setting', data);
};

/** Admin: PUT /admin/shops/business/:businessId/on-hold-reminder  { onHoldAutoReminder: boolean } */
exports.adminSetShopSetting = async (req, res) => {
    const enabled = (req.body || {}).onHoldAutoReminder;
    if (typeof enabled !== 'boolean') {
        throw new ValidationError('onHoldAutoReminder must be true or false');
    }
    const data = await svc.setShopAutoReminder(Number(req.params.businessId), enabled);
    return ResponseHelper.success(
        res,
        enabled ? 'Automatic on-hold reminders on for this shop' : 'Automatic on-hold reminders off for this shop',
        data
    );
};
