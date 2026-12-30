const { booking, users } = require('../../models');
const { sendNotification } = require('../../utils/notification');
const { sendAdminAlert } = require('../Admin/adminAlertService');
const { inferAlertType } = require('../../constants/adminAlertTypes');
const { NotFoundError, ValidationError } = require('../../middlewares/universalErrorHandler');
const { Op } = require('sequelize');

/**
 * Send notification to customer by booking ID
 * @param {string} bookingId - The booking ID
 * @param {string} title - Notification title
 * @param {string} body - Notification body
 * @param {object} data - Additional data to send with notification
 * @returns {object} Notification result
 */
async function sendNotificationToCustomer(bookingId, title, body, data = {}) {
    try {
        const bookingRecord = await booking.findOne({
            where: { id: bookingId },
            include: [{
                model: users,
                as: 'customer',
                attributes: ['id', 'firstName', 'lastName', 'email']
            }]
        });

        if (!bookingRecord) {
            throw new NotFoundError(`Booking with ID ${bookingId} not found`);
        }

        if (!bookingRecord.customer) {
            throw new NotFoundError(`Customer not found for booking ${bookingId}`);
        }

        const customerId = bookingRecord.customer.id;

        const notificationData = {
            bookingId,
            ...data
        };

        const result = await sendNotification(
            customerId,
            title,
            body,
            notificationData
        );

        return {
            success: result.sent,
            customerId,
            customerName: `${bookingRecord.customer.firstName} ${bookingRecord.customer.lastName}`,
            notificationResult: result
        };
    } catch (error) {
        console.error('Error in sendNotificationToCustomer:', error);
        throw error;
    }
}

/**
 * "I'm more than 15 min late" from the app, in words the office can act on: who, which order, pickup or delivery.
 * @returns {Promise<{alertType: string, title: string, body: string}|null>} null: not a late message
 */
async function lateAlert({ title, body, data, bookingId, senderId }) {
    const order = await booking.findByPk(bookingId, { attributes: ['id', 'orderTrackId', 'bookingStatusId'] });
    if (!order) return null;
    const alertType = inferAlertType({ title, body, data, bookingStatusId: order.bookingStatusId });
    if (alertType !== 'pickup_late' && alertType !== 'delivery_late') return null;
    const sender = senderId ? await users.findByPk(senderId, { attributes: ['firstName', 'lastName'] }) : null;
    const name = [sender?.firstName, sender?.lastName].filter(Boolean).join(' ').trim() || 'The driver';
    const leg = alertType === 'pickup_late' ? 'pickup' : 'delivery';
    return {
        alertType,
        title: `Driver late for ${leg}`,
        body: `${name} is more than 15 minutes late for the ${leg} of order #${order.orderTrackId || order.id}.`,
    };
}

/**
 * Send notification to admin(s)
 * @param {string} title - Notification title
 * @param {string} body - Notification body
 * @param {object} data - Additional data to send with notification
 * @param {string} adminId - Optional specific admin ID, if not provided sends to all admins
 * @param {number} senderId - The driver or shop that sent it, named in a "late" alert
 * @returns {object} Notification results
 */
async function sendNotificationToAdmin(title, body, data = {}, adminId = null, senderId = null) {
    try {
        const bookingId = data?.bookingId != null ? Number(data.bookingId) : null;
        const alertType =
            data?.alertType ||
            (data?.type ? inferAlertType({ title, body, data }) : null);

        const late = Number.isFinite(bookingId) ? await lateAlert({ title, body, data, bookingId, senderId }) : null;

        const result = await sendAdminAlert({
            alertType: late?.alertType || alertType,
            title: late?.title || title,
            body: late?.body || body,
            data,
            bookingId: Number.isFinite(bookingId) ? bookingId : null,
            zoneId: data?.zoneId != null ? Number(data.zoneId) : null,
            adminId,
        });

        if (result.totalAdmins === 0 && adminId) {
            throw new NotFoundError(`Admin with ID ${adminId} not found`);
        }

        return {
            alertType: result.alertType,
            totalAdmins: result.totalAdmins,
            successCount: result.successCount,
            skippedCount: result.skippedCount,
            results: result.results,
        };
    } catch (error) {
        console.error('Error in sendNotificationToAdmin:', error);
        throw error;
    }
}

/**
 * Send notification to zone admin by booking ID
 * @param {string} bookingId - The booking ID
 * @param {string} title - Notification title
 * @param {string} body - Notification body
 * @param {object} data - Additional data to send with notification
 * @returns {object} Notification result
 */
async function sendNotificationToZoneAdmin(bookingId, title, body, data = {}) {
    try {
        const bookingRecord = await booking.findOne({
            where: { id: bookingId },
            include: [{
                model: users,
                as: 'customer',
                include: [{
                    model: require('../../models').zone,
                    as: 'customerZone',
                    include: [{
                        model: users,
                        as: 'zoneAdmin',
                        attributes: ['id', 'firstName', 'lastName', 'email']
                    }]
                }]
            }]
        });

        if (!bookingRecord) {
            throw new NotFoundError(`Booking with ID ${bookingId} not found`);
        }

        const zoneAdminId = bookingRecord.zoneId;
        if (!zoneAdminId) {
            throw new NotFoundError(`Zone admin not found for booking ${bookingId}`);
        }

        const zoneAdmin = await users.findOne({
            where: {
                id: zoneAdminId,
                status: true
            }
        });

        if (!zoneAdmin) {
            throw new NotFoundError(`Zone admin with ID ${zoneAdminId} not found or inactive`);
        }

        const notificationData = {
            bookingId,
            ...data
        };

        const result = await sendNotification(
            zoneAdminId,
            title,
            body,
            notificationData
        );

        return {
            success: result.sent,
            zoneAdminId,
            zoneAdminName: `${zoneAdmin.firstName} ${zoneAdmin.lastName}`,
            notificationResult: result
        };
    } catch (error) {
        console.error('Error in sendNotificationToZoneAdmin:', error);
        throw error;
    }
}

/**
 * Send notification to multiple recipients (customer, admin, zone admin)
 * @param {string} bookingId - The booking ID
 * @param {string} title - Notification title
 * @param {string} body - Notification body
 * @param {object} options - Options for notification
 * @param {boolean} options.toCustomer - Send to customer
 * @param {boolean} options.toAdmin - Send to all admins
 * @param {boolean} options.toZoneAdmin - Send to zone admin
 * @param {object} data - Additional data to send with notification
 * @returns {object} Notification results
 */
async function sendNotificationToMultiple(bookingId, title, body, options = {}, data = {}) {
    const {
        toCustomer = false,
        toAdmin = false,
        toZoneAdmin = false
    } = options;

    const results = {
        customer: null,
        admin: null,
        zoneAdmin: null
    };

    try {
        if (toCustomer) {
            try {
                results.customer = await sendNotificationToCustomer(bookingId, title, body, data);
            } catch (error) {
                console.error('Failed to send to customer:', error);
                results.customer = { success: false, error: error.message };
            }
        }

        if (toAdmin) {
            try {
                results.admin = await sendNotificationToAdmin(title, body, { bookingId, ...data });
            } catch (error) {
                console.error('Failed to send to admin:', error);
                results.admin = { success: false, error: error.message };
            }
        }

        if (toZoneAdmin) {
            try {
                results.zoneAdmin = await sendNotificationToZoneAdmin(bookingId, title, body, data);
            } catch (error) {
                console.error('Failed to send to zone admin:', error);
                results.zoneAdmin = { success: false, error: error.message };
            }
        }

        return {
            success: true,
            results
        };
    } catch (error) {
        console.error('Error in sendNotificationToMultiple:', error);
        throw error;
    }
}

module.exports = {
    sendNotificationToCustomer,
    sendNotificationToAdmin,
    sendNotificationToZoneAdmin,
    sendNotificationToMultiple
};
