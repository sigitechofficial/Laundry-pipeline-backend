'use strict';

const crypto = require('crypto');
const { ConflictError } = require('../middlewares/universalErrorHandler');

// Placing an order can take several seconds (card hold, shop routing), so the
// lock lives longer than the shop-accept lock. It is released as soon as the
// order is placed; the TTL only matters if the process dies mid-request.
const LOCK_TTL_MS = 60 * 1000;
const WAIT_MS = 20 * 1000;
const RETRY_MS = 150;
const RELEASE_SCRIPT =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function getRedis() {
  try {
    const redis = require('../redis/redis');
    return redis?.isReady ? redis : null;
  } catch (_) {
    return null;
  }
}

/**
 * One order placement at a time per customer, so a double tap, a retry or two
 * parallel requests cannot both create a booking: the second waits, then sees
 * the first one's booking. Fails open (runs unlocked) when Redis is down, like
 * shopAcceptLock; the duplicate check in createBooking still runs then.
 */
async function withCustomerBookingLock(customerId, fn, options = {}) {
  const redis = options.redis !== undefined ? options.redis : getRedis();
  if (!redis) return fn();

  const key = `create-booking-lock:${customerId}`;
  const token = crypto.randomUUID();
  const waitMs = options.waitMs ?? WAIT_MS;
  const deadline = Date.now() + waitMs;

  for (;;) {
    let acquired;
    try {
      acquired = (await redis.set(key, token, { NX: true, PX: options.ttlMs ?? LOCK_TTL_MS })) === 'OK';
    } catch (err) {
      console.warn('[customerBookingLock] redis unavailable, placing order unlocked:', err?.message || err);
      return fn();
    }
    if (acquired) break;
    if (Date.now() >= deadline) {
      throw new ConflictError(
        'Your order is still being placed. Please check My Orders before trying again.',
        { code: 'BOOKING_IN_PROGRESS' }
      );
    }
    await sleep(RETRY_MS);
  }

  try {
    return await fn();
  } finally {
    try {
      await redis.eval(RELEASE_SCRIPT, { keys: [key], arguments: [token] });
    } catch (err) {
      console.warn('[customerBookingLock] release failed (expires on its own):', err?.message || err);
    }
  }
}

const IDEMPOTENCY_TTL_SECONDS = 24 * 60 * 60;

function idempotencyRedisKey(customerId, idempotencyKey) {
  return `create-booking-idem:${customerId}:${String(idempotencyKey).slice(0, 200)}`;
}

/** Booking id stored for this customer's Idempotency-Key, or null. */
async function getIdempotentBookingId(customerId, idempotencyKey) {
  if (!idempotencyKey) return null;
  const redis = getRedis();
  if (!redis) return null;
  try {
    const value = await redis.get(idempotencyRedisKey(customerId, idempotencyKey));
    const id = Number(value);
    return Number.isInteger(id) && id > 0 ? id : null;
  } catch (_) {
    return null;
  }
}

async function rememberIdempotentBookingId(customerId, idempotencyKey, bookingId) {
  if (!idempotencyKey || !bookingId) return;
  const redis = getRedis();
  if (!redis) return;
  try {
    await redis.set(idempotencyRedisKey(customerId, idempotencyKey), String(bookingId), {
      EX: IDEMPOTENCY_TTL_SECONDS,
    });
  } catch (err) {
    console.warn('[customerBookingLock] idempotency key not stored:', err?.message || err);
  }
}

module.exports = {
  withCustomerBookingLock,
  getIdempotentBookingId,
  rememberIdempotentBookingId,
  LOCK_TTL_MS,
};
