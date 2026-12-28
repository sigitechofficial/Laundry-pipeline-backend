'use strict';

/**
 * services/referrals/referralService.js signInPrompt: after a Google / Apple sign-in, should the
 * app / website show the optional "Got a friend's code?" step? (database stubbed)
 *   node tests/referralSignInPrompt.test.js
 */

const assert = require('assert/strict');
const Module = require('module');

const MIN = 60 * 1000;
let state;
function reset(over = {}) {
  state = {
    program: { id: 7, enabled: true, promotionId: 70, friendValidDays: 30, rewardAmount: 5, currency: 'GBP',
      friendDiscountMode: 'amount', friendDiscountValue: 10, friendMinOrder: 20, friendMaxDiscount: null },
    users: [
      { id: 9, userTypeId: 2, createdAt: new Date(Date.now() - 2 * MIN) },
      { id: 10, userTypeId: 2, createdAt: new Date(Date.now() - 29 * MIN) },
      { id: 11, userTypeId: 2, createdAt: new Date(Date.now() - 31 * MIN) },
      { id: 12, userTypeId: 3, createdAt: new Date() },
      { id: 13, userTypeId: 2, createdAt: null },
    ],
    referrals: [],
    orders: 0,
    throwOn: null,
    ...over,
  };
}
const models = {
  sequelize: { transaction: async (fn) => fn({}) },
  users: {
    async findByPk(id) {
      if (state.throwOn === 'users') throw new Error('db down');
      return state.users.find((u) => u.id === Number(id)) || null;
    },
  },
  customerReferral: { async count({ where }) { return state.referrals.filter((r) => r.refereeId === where.refereeId).length; } },
  referralProgram: { async findOne() { return state.program; } },
  referralEvent: { async create() {} },
  booking: { async count() { return state.orders; } },
};
Module._load = ((load) => function (request, parent, isMain) {
  if (request.endsWith('/models')) return models;
  if (request.endsWith('promotions/customerCreditService')) return {};
  if (request.endsWith('utils/currencySymbols')) return { currencySymbolOf: () => '£', warmCurrencySymbols: async () => {} };
  return load.call(this, request, parent, isMain);
})(Module._load);

const { signInPrompt } = require('../services/referrals/referralService');

async function run() {
  console.warn = () => {};

  reset();
  const p = await signInPrompt(9);
  assert.ok(p, 'account made 2 minutes ago: step shown');
  assert.match(p.friendOffer, /£10 off/, 'carries the friend offer label');

  reset();
  assert.ok(await signInPrompt(10), '29 minutes old (Apple phone step signs in again): still shown');
  reset();
  assert.equal(await signInPrompt(11), null, '31 minutes old: an existing account, not shown');
  reset();
  assert.equal(await signInPrompt(12), null, 'not a customer: not shown');
  reset();
  assert.equal(await signInPrompt(13), null, 'no join time: not shown');
  reset();
  assert.equal(await signInPrompt(404), null, 'unknown user: not shown');
  reset();
  assert.equal(await signInPrompt(null), null, 'no user id: not shown');

  reset({ program: { ...state.program, enabled: false } });
  assert.equal(await signInPrompt(9), null, 'referrals off: not shown');
  reset({ program: null });
  assert.equal(await signInPrompt(9), null, 'no program yet: not shown');

  reset({ referrals: [{ refereeId: 9 }] });
  assert.equal(await signInPrompt(9), null, 'already has a referral (any status): not shown');
  reset({ orders: 1 });
  assert.equal(await signInPrompt(9), null, 'already has an order: not shown');

  reset({ throwOn: 'users' });
  assert.equal(await signInPrompt(9), null, 'database error: never throws, not shown');

  console.log('referralSignInPrompt: all passed');
}

run().catch((e) => { console.error(e); process.exit(1); });
