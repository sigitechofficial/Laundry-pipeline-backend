'use strict';

/**
 * A payment brings its Stripe fee within seconds: calls close together share one read, a call
 * during a read is followed by another, and nothing runs where the job was not started.
 *   npm run test:stripe-fee-soon
 */
const assert = require('assert');

// A clock moved by hand.
let now = 0;
const timers = new Set();
const add = (fn, ms, every) => { const t = { fn, at: now + ms, every, unref() {} }; timers.add(t); return t; };
global.setTimeout = (fn, ms) => add(fn, ms, 0);
global.setInterval = (fn, ms) => add(fn, ms, ms);
const tick = (ms) => {
  now += ms;
  for (const t of [...timers]) {
    if (t.at > now) continue;
    if (t.every) t.at += t.every; else timers.delete(t);
    t.fn();
  }
};
process.env.STRIPE_SECRET_KEY = 'sk_test_fake';
let reads = 0;
let release = [];
const stub = (path, exports) => {
  const id = require.resolve(path);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};
stub('../models', { stripeFee: { max: async () => null, min: async () => null, bulkCreate: async () => {}, findAll: async () => [] }, booking: { findAll: async () => [] }, tip: { findAll: async () => [] }, sequelize: { query: async () => [], QueryTypes: {} } });
stub('../services/Admin/runtimeSettingsService', { getBoolean: async () => true });
stub('../controllers/stripe', {
  listBalanceTransactions: () => { reads += 1; return new Promise((ok) => release.push(() => ok({ data: [], has_more: false }))); },
});
const fees = require('../services/payments/stripeFeeService');
const settle = async () => { for (let i = 0; i < 30; i += 1) await new Promise(setImmediate); };
const finish = async () => { release.forEach((f) => f()); release = []; await settle(); };

(async () => {
  fees.syncSoon();
  tick(60e3);
  await settle();
  assert.equal(reads, 0, 'not started: no read');

  fees.startStripeFeeSyncJob();
  await settle();
  assert.equal(reads, 1, 'reads once at start');
  await finish();

  fees.syncSoon(); fees.syncSoon(); fees.syncSoon();
  tick(4e3); await settle();
  assert.equal(reads, 1);
  tick(1e3); await settle();
  assert.equal(reads, 2, 'three calls, one read after 5 seconds');

  fees.syncSoon();
  tick(5e3); await settle();
  assert.equal(reads, 2, 'never two at once');
  await finish();
  tick(5e3); await settle();
  assert.equal(reads, 3, 'followed by one more');
  await finish();
  tick(5 * 60e3); await settle();
  assert.equal(reads, 4, 'the interval still runs');
  await finish();
  console.log('stripeFeeSoon.unit.test.js: all assertions passed');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
