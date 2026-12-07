'use strict';

/**
 * Status changes made by an admin through PATCH /admin/editOrder/:orderId.
 *
 * The edit used to write any bookingStatusId as a plain column update: no history,
 * no refund / hold release on Cancelled, no cashback or shop wallet credit on
 * Completed. This module checks the move, then runs the same money steps the
 * normal flows run:
 *   - Cancelled (19) → cancelBookingService.cancelBookingByAdmin (no fee).
 *   - Delivered (16) / Completed (17) → runAdminDeliveredSideEffects, only when the
 *     order is fully paid (or it is cash the admin confirms was collected).
 *   - anything else → status + history row.
 */

const {
    booking,
    billingDetails,
    bookingHistory,
} = require('../../models');
const { ValidationError } = require('../../middlewares/universalErrorHandler');
const { resolveBalancePaymentMethod } = require('../../utils/invoicePaymentSummary');
const { bookingWallClockNow } = require('../../utils/countryTimeZone');

const STATUS = Object.freeze({
    IN_TRANSIT_TO_FACILITY: 7,
    DELIVERED: 16,
    COMPLETED: 17,
    CANCELLED: 19,
    RETURN_TO_PROCESSING: 20,
    REFUNDED: 21,
    ISSUE_RESOLVING: 22,
    ISSUE_RESOLVED: 23,
});
const DELIVERED_STATUSES = new Set([STATUS.DELIVERED, STATUS.COMPLETED]);
const ISSUE_STATUSES = new Set([STATUS.ISSUE_RESOLVING, STATUS.ISSUE_RESOLVED]);
/** Statuses that mean the laundry has been collected from the customer. */
const PICKED_UP_STATUSES = new Set([7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 20]);

const sid = (v) => Number(v);

/**
 * Throws a readable ValidationError (400) for a move the edit must not make.
 * Pure: `pickedUp` says whether the laundry has been collected (history / pickup stamp).
 */
function assertAdminStatusTransition({ from, to, pickedUp }) {
    from = sid(from);
    to = sid(to);
    if (!Number.isInteger(to) || to <= 0) {
        throw new ValidationError('Choose a valid order status.');
    }
    if (from === to) return;

    if (from === STATUS.CANCELLED) {
        throw new ValidationError(
            'This order is cancelled and its payment has been released or refunded, so its status cannot be changed. Ask the customer to place a new order.'
        );
    }
    if (to === STATUS.REFUNDED) {
        throw new ValidationError(
            'To refund an order use Refund on the order page: it returns the money and sets Refunded.'
        );
    }
    if (from === STATUS.REFUNDED && to !== STATUS.CANCELLED && !ISSUE_STATUSES.has(to)) {
        throw new ValidationError(
            'This order has been refunded, so it cannot go back to an active status.'
        );
    }
    if (DELIVERED_STATUSES.has(from) && !DELIVERED_STATUSES.has(to) && !ISSUE_STATUSES.has(to)) {
        throw new ValidationError(
            to === STATUS.CANCELLED
                ? 'This order has already been delivered, so it cannot be cancelled. Use Refund on the order page instead.'
                : 'This order has already been delivered, so it cannot go back to an active status.'
        );
    }
    if (DELIVERED_STATUSES.has(to) && !pickedUp) {
        throw new ValidationError(
            'This order has not been collected from the customer yet, so it cannot be marked delivered.'
        );
    }
}

async function hasBeenPickedUp(bookingRow) {
    if (bookingRow.pickupCompletedAt) return true;
    if (PICKED_UP_STATUSES.has(sid(bookingRow.bookingStatusId))) return true;
    const row = await bookingHistory.findOne({
        where: { bookingId: bookingRow.id, bookingStatusId: [...PICKED_UP_STATUSES] },
        attributes: ['id'],
    });
    return !!row;
}

function money(n) {
    return Math.round((Number(n) || 0) * 100) / 100;
}

/**
 * Delivered / Completed needs the invoice finalized and nothing left to pay. A cash
 * balance passes only when the admin confirms it was collected (`cashCollected: true`).
 * Returns { paid, cashToRecord }.
 */
async function assertPaidForDelivered(bookingRow, { cashCollected = false } = {}) {
    const invoiceManagementService = require('../Agent/invoiceManagementService');
    if (bookingRow.invoiceStatus !== 'finalized') {
        throw new ValidationError(
            'The invoice for this order has not been finalized yet, so it cannot be marked delivered.'
        );
    }
    const summary = await invoiceManagementService.getPaymentSummaryForBooking(bookingRow.id);
    const due = money(summary?.amountDueNow);
    if (due <= 0.02) return { paid: true, cashToRecord: 0, summary };

    const cashBalance = resolveBalancePaymentMethod(bookingRow) === 'cash';
    if (cashBalance && cashCollected === true) {
        return { paid: false, cashToRecord: due, summary };
    }
    const amount = due.toFixed(2);
    if (cashBalance) {
        throw new ValidationError(
            `This cash order still has ${amount} to collect. Record the cash first, or confirm the cash was collected (cashCollected: true).`,
            { code: 'ORDER_NOT_PAID', amountDueNow: due }
        );
    }
    throw new ValidationError(
        `This order is not fully paid (${amount} still due on the card), so it cannot be marked delivered.`,
        { code: 'ORDER_NOT_PAID', amountDueNow: due }
    );
}

/**
 * Same writes as the shop's "Record cash" (POST /agent/recordCashPayment): bill Paid,
 * promotions settled, booking paid in cash, unpaid fees on the bill settled. Returns the
 * cash amount for the shop's cash ledger (without fees from earlier orders).
 */
async function recordCashCollectedByAdmin(bookingId, summary) {
    const outstandingFeeService = require('../outstandingFeeService');
    const bookingPromotionService = require('../promotions/bookingPromotionService');
    const collected = money(summary?.amountDueNow);
    const fullOrderTotal = summary?.orderSummary?.totalOrderAmount ?? collected;
    const earlierFeesInCash = await outstandingFeeService.feesOnBill(bookingId);

    await billingDetails.update(
        { total: fullOrderTotal, paymentStatus: 'Paid' },
        { where: { bookingId } }
    );
    await bookingPromotionService.settleForBooking(bookingId);
    await booking.update(
        { orderAmount: fullOrderTotal, paymentConfirmed: true, balanceCollectedVia: 'cash' },
        { where: { id: bookingId } }
    );
    await outstandingFeeService.settleForBooking(bookingId, { via: 'cash' });
    return money(collected - earlierFeesInCash);
}

/**
 * What the normal delivery path (bookingDeliverToCustomer in controllers/Agent/agents.js)
 * does once an order is delivered: cashback + unused-discount credit, shop wallet credit,
 * review request. Kept in one function so it can be swapped for the shared delivered
 * helper later. Every step is idempotent and never throws.
 */
async function runAdminDeliveredSideEffects(bookingId, { customerId, orderTrackId, walletOptions = {} } = {}) {
    const bookingPromotionService = require('../promotions/bookingPromotionService');
    const agentWalletService = require('../Agent/agentWalletService');
    const out = {};

    await bookingPromotionService.issueCashbackForBooking(bookingId);
    await bookingPromotionService.issueDiscountCreditForBooking(bookingId);

    try {
        out.wallet = await agentWalletService.creditAgentForPaidBooking(bookingId, walletOptions);
    } catch (err) {
        console.error(`[agentWallet] Credit failed for booking ${bookingId}:`, err.message);
        out.wallet = { credited: false, reason: err.message };
    }

    try {
        const { notifyCustomerRequestReview } = require('../../utils/reviewNotify');
        notifyCustomerRequestReview({ customerId, bookingId, orderTrackId }).catch((err) =>
            console.warn('[adminDelivered] requestShopReview notify failed:', err?.message || err)
        );
    } catch (err) {
        console.warn('[adminDelivered] requestShopReview setup failed:', err?.message || err);
    }
    return out;
}

async function writeHistory(bookingId, statusId, adminUserId) {
    const { date, time } = await bookingWallClockNow(bookingId);
    await bookingHistory.create({
        bookingId,
        bookingStatusId: statusId,
        date,
        time,
        actorType: 'admin',
        actorUserId: adminUserId || null,
    });
}

/**
 * Checks done before editOrder saves anything. Returns a plan for applyAdminStatusChange,
 * or null when the status is not changing.
 */
async function prepareAdminStatusChange(bookingRow, nextStatusId, { cashCollected = false } = {}) {
    if (nextStatusId === undefined || nextStatusId === null || nextStatusId === '') return null;
    const from = sid(bookingRow.bookingStatusId);
    const to = sid(nextStatusId);
    if (from === to) return null;

    assertAdminStatusTransition({ from, to, pickedUp: await hasBeenPickedUp(bookingRow) });

    const plan = { from, to };
    if (DELIVERED_STATUSES.has(to) && !DELIVERED_STATUSES.has(from)) {
        await assertPaidForDelivered(bookingRow, { cashCollected });
        plan.delivered = true;
    }
    return plan;
}

/** Applies a prepared change (after editOrder's other fields are saved). */
async function applyAdminStatusChange(bookingId, plan, { adminUserId = null, cashCollected = false, reasonText = null } = {}) {
    if (!plan) return null;

    if (plan.to === STATUS.CANCELLED) {
        const cancelBookingService = require('../Customer/cancelBookingService');
        const result = await cancelBookingService.cancelBookingByAdmin(bookingId, { adminUserId, reasonText });
        return { bookingStatusId: STATUS.CANCELLED, cancellation: result };
    }

    if (plan.delivered) {
        // Re-check: the same edit may have changed the invoice lines or tip.
        const fresh = await booking.findByPk(bookingId);
        const { cashToRecord, summary } = await assertPaidForDelivered(fresh, { cashCollected });
        const walletOptions = {};
        if (cashToRecord > 0) {
            walletOptions.cashCollectedAmount = await recordCashCollectedByAdmin(bookingId, summary);
        }
        await booking.update({ bookingStatusId: plan.to }, { where: { id: bookingId } });
        await writeHistory(bookingId, plan.to, adminUserId);
        const effects = await runAdminDeliveredSideEffects(bookingId, {
            customerId: fresh.customerId,
            orderTrackId: fresh.orderTrackId,
            walletOptions,
        });
        return { bookingStatusId: plan.to, delivered: true, cashRecorded: cashToRecord > 0, wallet: effects.wallet };
    }

    await booking.update({ bookingStatusId: plan.to }, { where: { id: bookingId } });
    await writeHistory(bookingId, plan.to, adminUserId);
    return { bookingStatusId: plan.to };
}

module.exports = {
    STATUS,
    assertAdminStatusTransition,
    prepareAdminStatusChange,
    applyAdminStatusChange,
    runAdminDeliveredSideEffects,
};
