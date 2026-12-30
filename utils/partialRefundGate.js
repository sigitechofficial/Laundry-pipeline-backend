'use strict';

/**
 * When admin may give back only a PART of an order's money.
 *
 * Only once the order is delivered and paid in full: from then on the shop's earning is in
 * its wallet, so the refund takes the right share from the shop and from the platform.
 * Before that the bill can still change, and there are other ways: Edit order (the
 * difference goes back by itself), cancel the order, or a full refund.
 */
const DELIVERED_STATUS_IDS = [16, 17, 22, 23]; // Delivered, Completed, Issue resolving, Issue resolved

/** Why a partial refund is not possible now, or null when it is. */
function partialRefundBlockedReason({ bookingStatusId, paymentStatus } = {}) {
  if (!DELIVERED_STATUS_IDS.includes(Number(bookingStatusId))) {
    return 'A partial refund is possible after the order is delivered and paid. Before that, use Edit order, cancel the order, or refund it in full.';
  }
  if (String(paymentStatus || '').toLowerCase() !== 'paid') {
    return 'A partial refund is possible after the order is paid in full. The balance of this order is still unpaid.';
  }
  return null;
}

module.exports = { DELIVERED_STATUS_IDS, partialRefundBlockedReason };
