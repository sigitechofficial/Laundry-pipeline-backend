'use strict';

/**
 * Whose fault a failed attempt was, and what cancelling costs after a collection trip that the
 * customer wasted (they were not there, or moved the time while the driver was out).
 *
 * The customer pays for a wasted trip once: the "driver has set off" cancellation fee, less the
 * fees already taken (or owed) for this order's wasted collection trips. So a forgiven no-show
 * costs the full fee when they cancel, and a charged one is not charged again.
 */

const round = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** calculateNoShowFee's reasons for a trip that failed because of the driver. */
const DRIVERS_FAULT = /^(Driver arrived|Marked before)/;

/** True when the attempt failed because of the customer (pure). */
function isCustomersMiss(attempt, type = 'pickup') {
  if (!attempt || attempt.attemptType !== type || attempt.status !== 'failed') return false;
  // The driver picked a reason that never costs the customer (e.g. van broke down).
  if (attempt.failureChargesFee === false || attempt.failureChargesFee === 0) return false;
  return !(attempt.feeWaived && DRIVERS_FAULT.test(attempt.feeWaiveReason || ''));
}

/**
 * Fee to cancel after wasted collection trips, or null when there was none (the normal rules
 * then apply). `setOffFee` is the policy's fee once the driver has set off; `movedTrips` are this
 * order's booking_reschedules rows that ended a collection trip (a late driver's are free).
 */
function cancelFeeAfterMissedPickups(attempts, setOffFee, movedTrips = []) {
  const missed = (attempts || []).filter((a) => isCustomersMiss(a));
  const moved = (movedTrips || []).filter((r) => !r.driverLate);
  if (!missed.length && !moved.length) return null;
  const noShowFees = round(missed.reduce((sum, a) => sum + (a.feeWaived ? 0 : Number(a.feeAmount) || 0), 0));
  const moveFees = round(moved.reduce((sum, r) => sum + (Number(r.charge) || 0), 0));
  return {
    charge: round(Math.max(0, (Number(setOffFee) || 0) - noShowFees - moveFees)),
    noShowFees,
    moveFees,
    missed: missed.length,
  };
}

module.exports = { isCustomersMiss, cancelFeeAfterMissedPickups };
