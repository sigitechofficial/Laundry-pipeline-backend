'use strict';

/**
 * What happens once an order is Delivered (status 17), whichever way it got there:
 * the driver handing it over (controllers/Agent/agents.js bookingDeliverToCustomer) or
 * leaving it unattended (services/Agent/noShowEnforcementService.js markAttemptUnattended).
 *
 *   1. WhatsApp "delivered" message;
 *   2. cashback becomes credit (when the invoice is paid; else when it is);
 *   3. a discount the paid invoice could not take goes to credit;
 *   4. the shop's wallet is credited for the paid order (idempotent per booking);
 *   5. the customer is asked to review the shop (fire-and-forget).
 *
 * Every step is idempotent or fire-and-forget and never throws into the caller: the
 * delivery itself has already happened.
 */

const bookingPromotionService = require('../promotions/bookingPromotionService');
const agentWalletService = require('./agentWalletService');

/** Same as agents.js tryCreditAgentWallet: credit the shop, log, never throw. */
async function creditShopWallet(bookingId, options = {}) {
    try {
        const result = await agentWalletService.creditAgentForPaidBooking(bookingId, options);
        if (result.credited) {
            console.log(`[agentWallet] Credited booking ${bookingId}: ${result.amount}`);
        }
        return result;
    } catch (err) {
        console.error(`[agentWallet] Credit failed for booking ${bookingId}:`, err.message);
        return { credited: false, reason: err.message };
    }
}

function requestReview({ customerId, bookingId, orderTrackId, logTag }) {
    try {
        const { notifyCustomerRequestReview } = require('../../utils/reviewNotify');
        notifyCustomerRequestReview({ customerId, bookingId, orderTrackId }).catch((err) =>
            console.warn(`[${logTag}] requestShopReview notify failed:`, err?.message || err)
        );
    } catch (err) {
        console.warn(`[${logTag}] requestShopReview setup failed:`, err?.message || err);
    }
}

/**
 * @param {number|string} bookingId
 * @param {{ customerId: number, orderTrackId?: string|null, logTag?: string, walletOptions?: object }} opts
 * @returns {Promise<{ cashbackIssued: number, discountCreditIssued: number, wallet: object }>}
 */
async function runPostDeliverySteps(bookingId, opts = {}) {
    const logTag = opts.logTag || 'postDelivery';
    try {
        const { notifyWhatsApp } = require('../whatsappService');
        notifyWhatsApp('delivered', bookingId);
    } catch (err) {
        console.warn(`[${logTag}] whatsapp delivered failed:`, err?.message || err);
    }

    // Delivered: cashback becomes credit now if the invoice is paid (else when it is).
    const cashbackIssued = await bookingPromotionService.issueCashbackForBooking(bookingId);
    // Same moment: a discount the paid invoice could not take goes to credit.
    const discountCreditIssued = await bookingPromotionService.issueDiscountCreditForBooking(bookingId);

    const walletResult = await creditShopWallet(bookingId, opts.walletOptions || {});

    // A referred friend's first order delivered and paid: the inviter's reward (never throws;
    // an unpaid order is picked up by the sweep in services/promotions/promotionJobs.js).
    await require('../referrals/referralService').onBookingCompleted(bookingId);

    requestReview({
        customerId: opts.customerId,
        bookingId,
        orderTrackId: opts.orderTrackId,
        logTag,
    });

    return { cashbackIssued, discountCreditIssued, wallet: walletResult };
}

module.exports = { runPostDeliverySteps, creditShopWallet };
