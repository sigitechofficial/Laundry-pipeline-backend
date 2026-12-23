'use strict';

/**
 * services/referrals/referralService.js signInCodeResult: a friend's code sent with a Google /
 * Apple sign-in. The code is optional: it never throws, and the answer tells the customer
 * whether it was added and why not (database stubbed).
 *   node tests/referralSignInCode.test.js
 */

const assert = require('assert/strict');
const Module = require('module');

let state;
function reset(over = {}) {
  state = {
    program: { id: 7, enabled: true, promotionId: 70, friendValidDays: 30, rewardAmount: 5, currency: 'GBP',
      friendDiscountMode: 'amount', friendDiscountValue: 10, friendMinOrder: 20, friendMaxDiscount: null },
    users: [
      { id: 1, referralCode: 'JDCAAAAAA', firstName: 'Amina', email: 'amina@x.test', phoneNum: '7400000001', status: true, verifiedAt: new Date(), userTypeId: 2 },
      { id: 2, referralCode: 'JDCBLCKDD', firstName: 'Blocked', email: 'b@x.test', phoneNum: '7400000002', status: false, verifiedAt: new Date(), userTypeId: 2 },
      { id: 9, referralCode: 'JDCNEWXYZ', firstName: 'New', email: 'new@x.test', phoneNum: '7400000009', status: true, verifiedAt: new Date(), userTypeId: 2, createdAt: new Date() },
    ],
    referrals: [],
    orders: 0,
    devices: {},
    ...over,
  };
}
const row = (o) => (o ? { ...o, update: async (v) => Object.assign(o, v) } : null);
const pick = (where) => (u) => Object.entries(where).every(([k, v]) => typeof v === 'object' ? true : String(u[k]) === String(v));

const models = {
  sequelize: { transaction: async (fn) => fn({}) },
  users: {
    async findOne({ where }) { return row(state.users.find(pick(where))); },
    async findByPk(id) { return row(state.users.find((u) => u.id === Number(id))); },
    async count({ where }) { return state.users.filter(pick(where)).length; },
  },
  customerReferral: {
    async findOne({ where }) { return row(state.referrals.find(pick(where))); },
    async create(v) { const r = { id: state.referrals.length + 1, ...v }; state.referrals.push(r); return row(r); },
  },
  referralProgram: { async findOne() { return state.program; } },
  referralEvent: { async create() {} },
  booking: { async count() { return state.orders; } },
  deviceToken: { async findAll({ where }) { return (state.devices[where.userId] || []).map((deviceId) => ({ deviceId })); } },
};
Module._load = ((load) => function (request, parent, isMain) {
  if (request.endsWith('/models')) return models;
  if (request.endsWith('promotions/customerCreditService')) return {};
  if (request.endsWith('utils/currencySymbols')) return { currencySymbolOf: () => '£', warmCurrencySymbols: async () => {} };
  return load.call(this, request, parent, isMain);
})(Module._load);

const { signInCodeResult } = require('../services/referrals/referralService');

async function run() {
  console.warn = () => {};

  // No code / empty: nothing to say.
  reset();
  assert.equal(await signInCodeResult({ userId: 9, code: undefined, newAccount: true }), null);
  assert.equal(await signInCodeResult({ userId: 9, code: '   ', newAccount: true }), null);
  assert.equal(state.referrals.length, 0);

  // New account, good code (any case / spaces): added, offer named.
  reset();
  let r = await signInCodeResult({ userId: 9, code: ' jdc-aaaaaa ', newAccount: true, deviceId: 'dev-9' });
  assert.equal(r.added, true);
  assert.equal(r.status, 'active');
  assert.equal(r.code, 'JDCAAAAAA');
  assert.equal(r.offerLabel, '£10 off your first order of £20 or more');
  assert.equal(r.message, 'Referral code added. £10 off your first order of £20 or more is ready at checkout.');
  assert.equal(state.referrals.length, 1);
  assert.deepEqual([state.referrals[0].referrerId, state.referrals[0].refereeId, state.referrals[0].source, state.referrals[0].status], [1, 9, 'signup', 'active']);

  // New account sharing the inviter's phone: added, but waits for an admin.
  reset();
  state.users[2].phoneNum = '7400000001';
  r = await signInCodeResult({ userId: 9, code: 'JDCAAAAAA', newAccount: true });
  assert.deepEqual([r.added, r.status], [true, 'review']);
  assert.match(r.message, /being checked/);

  // Review switched off in Settings (reviewChecks ''): the same sign-up counts straight away.
  reset();
  state.users[2].phoneNum = '7400000001';
  state.program.reviewChecks = '';
  r = await signInCodeResult({ userId: 9, code: 'JDCAAAAAA', newAccount: true });
  assert.deepEqual([r.added, r.status], [true, 'active']);
  // Only the phone check off: a shared phone/app install still waits.
  reset({ devices: { 1: ['dev-1'], 9: ['dev-1'] } });
  state.program.reviewChecks = 'same_email,same_device,same_address';
  state.users[2].phoneNum = '7400000001';
  r = await signInCodeResult({ userId: 9, code: 'JDCAAAAAA', newAccount: true });
  assert.deepEqual([r.added, r.status], [true, 'review'], 'same phone ignored, same device still checked');
  reset({ devices: { 1: ['dev-1'], 9: ['dev-1'] } });
  state.program.reviewChecks = 'same_phone,same_email,same_address';
  r = await signInCodeResult({ userId: 9, code: 'JDCAAAAAA', newAccount: true });
  assert.deepEqual([r.added, r.status], [true, 'active'], 'device check off');

  // Refused codes: not added, the reason given, never thrown.
  const refused = [
    ['unknown code', () => reset(), 'JDCZZZZZZ', /This referral code is not valid\./, 'REFERRAL_INVALID'],
    ['wrong shape', () => reset(), 'HELLO', /This referral code is not valid\./, 'REFERRAL_INVALID'],
    ['blocked inviter', () => reset(), 'JDCBLCKDD', /This referral code is not valid\./, 'REFERRAL_INVALID'],
    ['own code', () => reset(), 'JDCNEWXYZ', /can't use your own referral code/, 'REFERRAL_SELF'],
    ['offers switched off', () => reset({ program: { id: 7, enabled: false } }), 'JDCAAAAAA', /Referral offers are not running right now\./, 'REFERRAL_OFF'],
    ['no current offer', () => reset({ program: null }), 'JDCAAAAAA', /Referral offers are not running right now\./, 'REFERRAL_OFF'],
  ];
  for (const [name, setup, code, reason, reasonCode] of refused) {
    setup();
    r = await signInCodeResult({ userId: 9, code, newAccount: true });
    assert.equal(r.added, false, name);
    assert.equal(r.status, 'not_added', name);
    assert.match(r.reason, reason, name);
    assert.equal(r.reasonCode, reasonCode, name);
    assert.match(r.message, new RegExp(`^Referral code \\S+ wasn't added\\. `), name);
    assert.match(r.message, /Your account is ready, and the code is optional\.$/, name);
    assert.equal(state.referrals.length, 0, name);
  }

  // Database down: still an answer, never a throw.
  reset();
  const saved = models.referralProgram.findOne;
  models.referralProgram.findOne = async () => { throw new Error('connect ECONNREFUSED'); };
  r = await signInCodeResult({ userId: 9, code: 'JDCAAAAAA', newAccount: true });
  assert.equal(r.added, false);
  assert.equal(r.reasonCode, 'REFERRAL_NOT_ADDED');
  models.referralProgram.findOne = saved;

  // Existing account: never linked at sign-in; told why (unless it already has this code).
  reset();
  r = await signInCodeResult({ userId: 9, code: 'JDCAAAAAA', newAccount: false });
  assert.deepEqual([r.added, r.status], [false, 'not_added']);
  assert.match(r.message, /already have an account/);
  assert.match(r.message, /Refer a friend/);
  assert.equal(r.reasonCode, 'REFERRAL_EXISTING_ACCOUNT');
  assert.equal(state.referrals.length, 0);

  reset({ referrals: [{ id: 1, refereeId: 9, referrerId: 1, code: 'JDCAAAAAA', status: 'active' }] });
  assert.equal(await signInCodeResult({ userId: 9, code: 'jdcaaaaaa', newAccount: false }), null, 'same code already linked: nothing to say');
  r = await signInCodeResult({ userId: 9, code: 'JDCNEWXYZ', newAccount: false });
  assert.match(r.reason, /already used a referral code/);
  assert.equal(r.reasonCode, 'REFERRAL_ALREADY_USED');

  console.log('referralSignInCode: all tests passed');
}

run().catch((err) => { console.error(err); process.exit(1); });
