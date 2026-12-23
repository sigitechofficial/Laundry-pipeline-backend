'use strict';

/**
 * Referral settings save makes a Promotions offer. The live database stores promotions text in
 * latin1 (MySQL's latin1 = Windows-1252), so a character outside it (e.g. "→") made the insert
 * fail with "Incorrect string value" and Save showed "Something went wrong" (2026-12-23).
 * Every text the save writes to promotions must fit Windows-1252 (database stubbed).
 *   node tests/referralPromotionText.test.js
 */

const assert = require('assert/strict');
const Module = require('module');

// Windows-1252 characters above 0x7F that are not the same code point in Latin-1.
const CP1252_EXTRA = new Set('€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ');
function fitsLatin1(text) {
  return [...String(text)].every((ch) => ch.charCodeAt(0) <= 0xff || CP1252_EXTRA.has(ch));
}

let created = [];
const condition = { value: null, async update(v) { Object.assign(this, v); } };
const models = {
  sequelize: { transaction: async (fn) => fn({}) },
  referralProgram: {
    async findOne() { return null; },
    async update() {},
    async create(v) { return { id: 1, ...v }; },
  },
  referralEvent: { async create() {} },
  promotion: {
    async count() { return 0; },
    async update() {},
    async findByPk(id) { return { id, currency: 'GBP' }; },
  },
  promotionCondition: { async findOne() { return condition; } },
};
const promoAdmin = {
  async createPromotion(payload) { created.push(payload); return { id: 50, currency: payload.currency }; },
  async publishPromotion() {},
};
Module._load = ((load) => function (request, parent, isMain) {
  if (request.endsWith('/models')) return models;
  if (request.endsWith('promotions/customerCreditService')) return {};
  if (request.endsWith('Admin/promotionAdminService')) return promoAdmin;
  if (request.endsWith('utils/currencySymbols')) return { currencySymbolOf: () => '£', warmCurrencySymbols: async () => {} };
  return load.call(this, request, parent, isMain);
})(Module._load);

const { saveSettings } = require('../services/referrals/referralService');

function textsOf(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => textsOf(v, out));
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => textsOf(v, out));
  return out;
}

async function run() {
  assert.equal(fitsLatin1('Made by Referrals → Settings'), false, 'the check catches the arrow that broke live');
  assert.equal(fitsLatin1('£10 off – “first” order €'), true);

  const cases = [
    { friendDiscountMode: 'amount', friendDiscountValue: 10, friendMinOrder: 20 },
    { friendDiscountMode: 'percent', friendDiscountValue: 15, friendMaxDiscount: 25, friendMinOrder: '' },
  ];
  for (const offer of cases) {
    created = [];
    const out = await saveSettings({
      enabled: true, friendValidDays: 30, rewardAmount: 5, rewardMaxPerReferrer: 10, rewardExpiryDays: '',
      currency: 'GBP', changeNote: null, ...offer,
    }, 8, null);
    assert.equal(created.length, 1, 'a first save makes the friend offer');
    assert.equal(out.settings.promotionId, 50);
    const bad = textsOf(created[0]).filter((t) => !fitsLatin1(t));
    assert.deepEqual(bad, [], `promotion text the live database can't store: ${JSON.stringify(bad)}`);
    assert.ok(created[0].internalNotes, 'the offer still says where it is managed');
  }
  console.log('referralPromotionText: all passed');
}

run().catch((err) => { console.error(err); process.exit(1); });
