'use strict';

/**
 * Small helpers for hot agent-app reads (Home, badges, Arrived screen) that the app
 * polls every few seconds.
 *
 * Redis helpers fail open: when Redis is down or errors, the work runs as if there were
 * no cache, exactly as before these helpers existed.
 */

const KEY_PREFIX = 'agent-perf:';

function readyRedis() {
  try {
    const redis = require('../redis/redis');
    return redis?.isReady ? redis : null;
  } catch (_) {
    return null;
  }
}

/**
 * Run `fn` at most once per `seconds` for `key` across every API process: the first
 * caller in a window runs it, the others skip it. When `fn` fails, the window is
 * cleared so the next caller tries again, and the error reaches this caller.
 * @returns {Promise<{ ran: boolean, result?: any }>}
 */
async function runAtMostOncePer(key, seconds, fn) {
  const redis = readyRedis();
  const fullKey = KEY_PREFIX + key;
  if (redis) {
    let first;
    try {
      first = (await redis.set(fullKey, String(Date.now()), { NX: true, EX: seconds })) === 'OK';
    } catch (err) {
      console.warn('[shortLivedCache] redis unavailable, running unthrottled:', err?.message || err);
      first = true;
    }
    if (!first) return { ran: false };
  }
  try {
    return { ran: true, result: await fn() };
  } catch (err) {
    if (redis) await redis.del(fullKey).catch(() => {});
    throw err;
  }
}

/**
 * JSON value cached in Redis for `seconds`. `load` runs on a miss (or when Redis is
 * unavailable); `shouldCache(value)` can refuse to store a value.
 */
async function redisCachedJson(key, seconds, load, { shouldCache = () => true } = {}) {
  const redis = readyRedis();
  const fullKey = KEY_PREFIX + key;
  if (redis) {
    try {
      const hit = await redis.get(fullKey);
      if (hit != null) return JSON.parse(hit);
    } catch (err) {
      console.warn('[shortLivedCache] redis read failed:', err?.message || err);
    }
  }
  const value = await load();
  if (redis && value !== undefined && shouldCache(value)) {
    await redis.set(fullKey, JSON.stringify(value), { EX: seconds }).catch(() => {});
  }
  return value;
}

/** Drop a redisCachedJson / runAtMostOncePer key. Never throws. */
async function forgetKey(key) {
  const redis = readyRedis();
  if (!redis) return;
  await redis.del(KEY_PREFIX + key).catch(() => {});
}

/**
 * In-process memo for `ms` (static lookups: policies, reason lists). Concurrent callers
 * share one load; a failed load is not kept.
 */
const memo = new Map();
function memoFor(key, ms, load) {
  const now = Date.now();
  const hit = memo.get(key);
  if (hit && hit.expiresAt > now) return hit.promise;
  const promise = Promise.resolve().then(load);
  memo.set(key, { promise, expiresAt: now + ms });
  promise.catch(() => {
    if (memo.get(key)?.promise === promise) memo.delete(key);
  });
  if (memo.size > 1000) {
    for (const [k, v] of memo) if (v.expiresAt <= now) memo.delete(k);
  }
  return promise;
}

module.exports = {
  KEY_PREFIX,
  runAtMostOncePer,
  redisCachedJson,
  forgetKey,
  memoFor,
};
