'use strict';

/**
 * From when a driver who has arrived may mark "Customer not available".
 *
 * Normally: after the policy's wait at the door, and not before the customer's window starts.
 * With the admin's bypass (Runtime checks): outside the window (the wrong time or another day, past or to
 * come) it is enough to have waited `bypassMinutes` since "Arrived". Inside the window the policy's wait stays.
 */

const MINUTE = 60 * 1000;
const at = (v) => {
  const n = v == null ? NaN : new Date(v).getTime();
  return Number.isNaN(n) ? null : n;
};

/**
 * @param {{ arrivedAt: Date|string, graceMinutes: number, windowStart?: Date|null, windowEnd?: Date|null,
 *           bypassMinutes?: number|null, now?: number }} o  bypassMinutes: null when the bypass is off
 * @returns {{ allowedAt: number, waitMinutes: number, reason: 'wait'|'window'|'bypass', beforeWindow: boolean }}
 *   beforeWindow: marked from `allowedAt` (or now, if later) the customer's window has not started yet
 */
function noShowWait({ arrivedAt, graceMinutes, windowStart = null, windowEnd = null, bypassMinutes = null, now = Date.now() }) {
  const arrived = at(arrivedAt) ?? now;
  const start = at(windowStart);
  const end = at(windowEnd);
  const waited = arrived + (graceMinutes || 0) * MINUTE;
  let allowedAt = waited;
  let reason = 'wait';
  if (start != null && start > waited) {
    allowedAt = start;
    reason = 'window';
  }
  let waitMinutes = graceMinutes || 0;
  const outside = (start != null && arrived < start) || (end != null && arrived > end);
  if (bypassMinutes != null && outside && arrived + bypassMinutes * MINUTE < allowedAt) {
    allowedAt = arrived + bypassMinutes * MINUTE;
    waitMinutes = bypassMinutes;
    reason = 'bypass';
  }
  return { allowedAt, waitMinutes, reason, beforeWindow: start != null && Math.max(allowedAt, now) < start };
}

module.exports = { noShowWait };
