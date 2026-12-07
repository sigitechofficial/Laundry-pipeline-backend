'use strict';

/** Per-customer order lock: parallel calls run one at a time; Redis down → runs unlocked. */
const assert = require('assert');
const { withCustomerBookingLock } = require('../utils/customerBookingLock');

function fakeRedis() {
  const store = new Map();
  return {
    store,
    async set(key, value, opts) {
      if (opts?.NX && store.has(key)) return null;
      store.set(key, value);
      return 'OK';
    },
    async eval(_script, { keys, arguments: args }) {
      if (store.get(keys[0]) === args[0]) store.delete(keys[0]);
      return 1;
    },
  };
}

(async () => {
  const redis = fakeRedis();
  let running = 0;
  let maxRunning = 0;
  const work = async (n) => {
    running += 1;
    maxRunning = Math.max(maxRunning, running);
    await new Promise((r) => setTimeout(r, 30));
    running -= 1;
    return n;
  };
  const out = await Promise.all([1, 2, 3].map((n) => withCustomerBookingLock(7, () => work(n), { redis })));
  assert.deepStrictEqual(out, [1, 2, 3]);
  assert.strictEqual(maxRunning, 1, 'same customer must run one at a time');
  assert.strictEqual(redis.store.size, 0, 'lock released');

  // Different customers do not wait for each other.
  running = 0; maxRunning = 0;
  await Promise.all([1, 2].map((n) => withCustomerBookingLock(n, () => work(n), { redis })));
  assert.strictEqual(maxRunning, 2);

  // Released on error too.
  await assert.rejects(withCustomerBookingLock(7, async () => { throw new Error('boom'); }, { redis }), /boom/);
  assert.strictEqual(redis.store.size, 0);

  // Held too long → 409 with a readable message.
  redis.store.set('create-booking-lock:9', 'other');
  await assert.rejects(
    withCustomerBookingLock(9, async () => 1, { redis, waitMs: 50 }),
    (err) => err.statusCode === 409 || err.status === 409 || /still being placed/.test(err.message)
  );

  // No Redis → runs unlocked.
  assert.strictEqual(await withCustomerBookingLock(7, async () => 'ok', { redis: null }), 'ok');

  console.log('customerBookingLock.test.js: all passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
