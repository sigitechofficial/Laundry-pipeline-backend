'use strict';

/**
 * How many completed orders a shop needs with a customer before that customer
 * counts as its returning customer. Admin sets it in Runtime checks
 * (preferredShopMinCompletedOrders); the same number decides the preferred-shop
 * head-start and every "Returning" label in admin.
 */
const { RETURNING_CUSTOMER_MIN_COMPLETED } = require('../constants/bookingStatusIds');

async function getReturningCustomerMinCompleted() {
    try {
        const runtimeSettings = require('../services/Admin/runtimeSettingsService');
        const value = await runtimeSettings.getInteger('preferredShopMinCompletedOrders');
        return Number.isInteger(value) && value >= 1 ? value : RETURNING_CUSTOMER_MIN_COMPLETED;
    } catch (err) {
        console.warn('[returningCustomerThreshold] setting skipped:', err?.message || err);
        return RETURNING_CUSTOMER_MIN_COMPLETED;
    }
}

module.exports = { getReturningCustomerMinCompleted };
