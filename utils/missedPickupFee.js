'use strict';

/**
 * Cancelling after the driver came to collect and the customer was not there (a failed pickup
 * puts the order back to Awaiting Collection, but the trip and the card payment were made).
 *
 * The customer pays for a wasted trip once: the "driver has set off" cancellation fee, less the
 * no-show fees already taken (or owed) for this order's missed collections. So a forgiven
 * no-show costs the full fee when they cancel, a charged one is not charged again.
 */

const round = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** calculateNoShowFee's reasons for a trip that failed because of the driver. */
const DRIVERS_FAULT = /^(Driver arrived|Marked before)/;

/** True when the collection failed because of the customer (pure). */
function isCustomersMiss(attempt) {
  if (!attempt || attempt.attemptType !== 'pickup' || attempt.status !== 'failed') return false;
  // The driver picked a reason that never costs the customer (e.g. van broke down).
  if (attempt.failureChargesFee === false || attempt.failureChargesFee === 0) return false;
  return !(attempt.feeWaived && DRIVERS_FAULT.test(attempt.feeWaiveReason || ''));
}

/**
 * Fee to cancel after missed collections, or null when none was the customer's fault (the
 * normal rules then apply). `setOffFee` is the policy's fee once the driver has set off.
 */
function cancelFeeAfterMissedPickups(attempts, setOffFee) {
  const missed = (attempts || []).filter(isCustomersMiss);
  if (!missed.length) return null;
  const noShowFees = round(missed.reduce((sum, a) => sum + (a.feeWaived ? 0 : Number(a.feeAmount) || 0), 0));
  return { charge: round(Math.max(0, (Number(setOffFee) || 0) - noShowFees)), noShowFees };
}

module.exports = { isCustomersMiss, cancelFeeAfterMissedPickups };
