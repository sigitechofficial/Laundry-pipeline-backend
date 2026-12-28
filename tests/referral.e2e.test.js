'use strict';

/**
 * Refer a friend end to end through the real HTTP endpoints of a LOCAL stack
 * (docs/REFERRALS.md): settings → codes → sign-up / checkout link → friend's first order
 * gets the discount → delivered + paid → inviter's credit → reports → refund → review.
 * Positive and negative cases.
 *
 *   npm run test:referral-e2e
 *
 * Needs: backend (PROMO_TEST_BASE_URL) with PROMOTIONS_CHECKOUT_ENABLED=true, local MySQL +
 * Redis, Stripe TEST key. Makes new QA customers (emails qa-ref-…@example.test) each run.
 * An automatic public offer that beats £10 would win over the referral offer (best offer
 * wins), so any such local QA offer is paused during the run and put back after.
 * Env: PROMO_E2E_ADDRESS_ID (17), PROMO_E2E_AGENT_ID (44).
 */

require('dotenv').config();
const assert = require('assert');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { createClient } = require('redis');
const { Op } = require('sequelize');
const models = require('../models');
const { signAdminAccessToken } = require('../utils/adminJwt');
const { findZones } = require('../utils/findZones');

const BASE = process.env.PROMO_TEST_BASE_URL || 'http://localhost:3010';
const ADMIN_ID = Number(process.env.PROMO_TEST_ADMIN_ID || 1);
const ADDRESS_ID = Number(process.env.PROMO_E2E_ADDRESS_ID || 17);
const AGENT_ID = Number(process.env.PROMO_E2E_AGENT_ID || 44);
const RUN = `${Date.now() % 1000000}`;
const PREFIX = 'QA-REF';

const results = [];
function check(area, name, ok, detail = '') {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'} [${area}] ${name}${detail ? ` — ${detail}` : ''}`);
}

const T = {};
async function call(method, url, body, who) {
  const res = await fetch(BASE + url, {
    method,
    headers: { 'content-type': 'application/json', ...(who ? { accesstoken: T[who] } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, json, message: json?.message || json?.error || '', code: json?.code || json?.details?.code || json?.data?.code };
}
const admin = (m, u, b) => call(m, `/admin${u}`, b, 'admin');
const as = (who) => (m, u, b) => call(m, `/customer${u}`, b, who);
const agent = (m, u, b) => call(m, `/agent${u}`, b, 'agent');
const pub = (m, u, b) => call(m, `/customer${u}`, b, null);

let redis;
async function session(kind, id, userTypeId = 2) {
  const dv = `referral-e2e-${kind}`;
  if (kind === 'admin') {
    T[kind] = signAdminAccessToken({ id, email: `referral-e2e-${id}@local`, dvToken: dv, zoneId: '' });
    await redis.hSet(`tsh${id}`, { [dv]: T[kind] });
  } else {
    T[kind] = jwt.sign({ id, dvToken: dv, userTypeId }, process.env.JWT_ACCESS_SECRET, { expiresIn: '1h' });
    await redis.hSet(`id-${id}`, { [dv]: T[kind] });
  }
}

let n = 0;
/** A verified QA customer with an address at the test location. */
async function customer(name, extra = {}) {
  n += 1;
  const user = await models.users.create({
    firstName: name,
    lastName: 'Tester',
    email: `qa-ref-${RUN}-${n}@example.test`,
    phoneNum: `7${RUN.padStart(6, '0')}${String(n).padStart(3, '0')}`.slice(0, 10),
    countryCode: '+44',
    userTypeId: 2,
    status: true,
    verifiedAt: new Date(),
    password: 'x',
    ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== 'noAddress')),
  });
  let addressId = null;
  if (!extra.noAddress) {
    const a = await models.addressDb.findByPk(ADDRESS_ID);
    // Each QA customer lives at their own address : the same address as the
    // inviter is a review case of its own (section M). ~45 m apart, all inside the test zone.
    const addr = await models.addressDb.create({
      userId: user.id, streetAddress: `${n} QA Referral Road, London`, postalcode: `QA${RUN.slice(-3)} ${n}`,
      lat: Number(a.lat) - 0.0004 * n, lng: a.lng,
    });
    addressId = addr.id;
  }
  await session(`u${user.id}`, user.id);
  return { id: user.id, user, addressId, api: as(`u${user.id}`) };
}

const dayPlus = (d) => new Date(Date.now() + d * 86400000).toISOString().slice(0, 10);
let zoneId;
let shopId;
let loc;

async function book(c, tag, extra = {}) {
  const marker = `${PREFIX} ${RUN} ${tag}`;
  // The app takes the same order within 2 minutes as a duplicate: age this customer's recent ones.
  await models.sequelize.query(
    'UPDATE bookings SET createdAt = DATE_SUB(createdAt, INTERVAL 10 MINUTE) WHERE customerId = :id AND createdAt > DATE_SUB(UTC_TIMESTAMP(), INTERVAL 5 MINUTE)',
    { replacements: { id: c.id } }
  );
  const res = await c.api('POST', '/createBooking', {
    collectionDate: dayPlus(3), collectionTimeFrom: '09:00', collectionTimeTo: '11:00',
    deliveryDate: dayPlus(6), deliveryTimeFrom: '17:00', deliveryTimeTo: '19:00',
    frequency: 'Just Once',
    pickUpAddress: await models.addressDb.findByPk(c.addressId, { attributes: ['lat', 'lng'] }).then((a) => ({ lat: Number(a.lat), lng: Number(a.lng) })),
    pickUpAddressId: c.addressId,
    dropOffSamePickUp: true,
    services: [{ serviceId: 2, categoryId: 1, subCategoryId: 1, items: 2 }],
    totalItems: 2,
    totalBags: 1,
    paymentType: 'cash',
    tipAmount: 0,
    driverInstruction: marker,
    driverInstructionOptions: 'Collect from me in person',
    driverInstructionOptions1: 'Deliver to me in person',
    timeZone: 'Europe/London',
    ...extra,
  });
  const row = await models.booking.findOne({ where: { customerId: c.id, driverInstruction: marker }, order: [['id', 'DESC']], attributes: ['id', 'bookingStatusId'] });
  assert.ok(row, `booking "${tag}" was not created: ${res.status} ${res.message}`);
  return row;
}
/** The shop adds Standard Trousers £7.50 ×2 + Wool £9 = £24. */
async function shopAdds(c, bookingId) {
  await models.booking.update({ bookingStatusId: 8, laundryShopId: shopId }, { where: { id: bookingId } });
  const r = await agent('POST', '/AgentAddSerivces', {
    bookingId,
    services: [{ serviceId: 2, categoryId: 1, subCategoryId: 1, items: 2 }, { serviceId: 2, categoryId: 1, subCategoryId: 2, items: 1 }],
    timeZone: 'Europe/London',
  });
  assert.strictEqual(r.status, 200, `AgentAddSerivces: ${r.message}`);
  return detail(c, bookingId);
}
const detail = async (c, bookingId) => (await c.api('GET', `/bookingDetailsById?bookingId=${bookingId}`)).json?.data || {};
const discountOf = (d) => Number(d.paymentSummary?.orderSummary?.discount || 0);
const dueOf = (d) => Number(d.paymentSummary?.amountDueNow || 0);
async function payCash(c, bookingId) {
  const d = await detail(c, bookingId);
  const r = await agent('POST', '/recordCashPayment', { bookingId, amountCollected: dueOf(d) });
  assert.strictEqual(r.status, 200, `recordCashPayment: ${r.message}`);
}
async function deliver(bookingId) {
  await models.booking.update({ bookingStatusId: 14 }, { where: { id: bookingId } });
  return agent('PATCH', `/bookingDeliverToCustomer/${bookingId}`, {
    driverLat: Number(loc.lat), driverLng: Number(loc.lng), timeZone: 'Europe/London',
  });
}
const creditOf = async (c) => Number((await c.api('GET', '/credit')).json?.data?.balance || 0);
const referralOf = (refereeId) => models.customerReferral.findOne({ where: { refereeId } });
const settings = (body) => admin('PUT', '/referrals/settings', {
  enabled: true, friendDiscountMode: 'amount', friendDiscountValue: 10, friendMinOrder: 20, friendValidDays: 30,
  rewardAmount: 5, rewardMaxPerReferrer: 2, rewardExpiryDays: null, currency: 'GBP', changeNote: `${PREFIX} ${RUN}`, ...body,
});

async function main() {
  assert.strictEqual(process.env.NODE_ENV, 'development', 'NODE_ENV must be development');
  assert.ok(/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE), 'local backend only');
  assert.ok(['127.0.0.1', 'localhost', '::1'].includes(String(models.sequelize.config.host)), 'local database only');
  assert.ok(String(process.env.STRIPE_SECRET_KEY || '').startsWith('sk_test_'), 'Stripe TEST key only');

  redis = createClient({ url: 'redis://127.0.0.1:6379' });
  await redis.connect();
  await session('admin', ADMIN_ID);
  await session('agent', AGENT_ID, 3);
  shopId = (await models.addressDb.findOne({ where: { userId: AGENT_ID }, attributes: ['id'] }))?.id;
  assert.ok(shopId, `agent ${AGENT_ID} has no shop address`);
  for (const k of await redis.keys('rl:promo:*')) await redis.del(k);
  loc = await models.addressDb.findByPk(ADDRESS_ID);
  zoneId = (await findZones(Number(loc.lat), Number(loc.lng)))?.[0]?.id;
  assert.ok(zoneId, 'test address must be inside a zone');

  // Local QA leftovers that would beat the referral offer for everyone: paused for the run.
  const rivals = await models.promotion.findAll({
    where: { status: 'active', activationType: 'automatic', systemKey: null },
    attributes: ['id', 'status', 'updatedAt'],
  });
  await models.promotion.update({ status: 'paused' }, { where: { id: rivals.map((r) => r.id) }, silent: true });

  try {
    // ── A. Settings: validation ──
    {
      const bad = [
        [{ friendDiscountMode: 'percent', friendDiscountValue: 150 }, 'percent over 100'],
        [{ friendDiscountValue: 0 }, 'discount of 0'],
        [{ friendDiscountValue: -5 }, 'negative discount'],
        [{ friendDiscountMode: 'free' }, 'unknown mode'],
        [{ rewardAmount: -1 }, 'negative reward'],
        [{ friendValidDays: 0 }, '0 valid days'],
        [{ friendValidDays: 400 }, 'over 365 valid days'],
        [{ friendMinOrder: -1 }, 'negative minimum order'],
        [{ friendDiscountValue: 10.555 }, 'more than 2 decimals'],
        [{ currency: 'POUNDS' }, 'bad currency'],
      ];
      for (const [body, label] of bad) {
        const r = await settings(body);
        check('settings', `refused: ${label}`, r.status === 400, `${r.status} ${r.message}`);
      }
      const off = await settings({ enabled: false });
      check('settings', 'referrals can be switched off', off.status === 200 && off.json.data.settings.enabled === false);
      const check0 = await pub('GET', '/referral/check?code=JDCAAAAAA');
      check('code', 'switched off: code check says not running', check0.json?.data?.valid === false && /not running/.test(check0.json.data.reason), check0.json?.data?.reason);
      const on = await settings({});
      check('settings', 'switched on: £10 off first order of £20+, £5 reward', on.status === 200 && on.json.data.settings.friendOfferLabel === '£10 off your first order of £20 or more', on.json?.data?.settings?.friendOfferLabel);
      const offStill = await settings({ enabled: false });
      const back = await settings({});
      check('settings', 'same offer values keep the same offer (no new promotion)', offStill.json.data.settings.promotionId === back.json.data.settings.promotionId && back.json.data.settings.promotionId === on.json.data.settings.promotionId);
      const hist = await admin('GET', '/referrals/settings');
      check('settings', 'every save is kept in the history with who saved it', hist.json.data.history.length >= 4 && hist.json.data.history[0].by?.id === ADMIN_ID && hist.json.data.history[0].isCurrent);
    }
    const promoId = (await admin('GET', '/referrals/settings')).json.data.settings.promotionId;

    // ── B. Admin Promotions keep away from the referral offer ──
    {
      const list = await admin('GET', '/promotions?limit=200');
      check('promotions', 'referral offer is not in the Promotions list', !(list.json?.data?.rows || list.json?.data || []).some?.((p) => p.id === promoId));
      const upd = await admin('PUT', `/promotions/${promoId}`, { discountValue: 50 });
      check('promotions', 'editing it in Promotions is refused', upd.status === 400 && /Referrals/.test(upd.message), `${upd.status} ${upd.message}`);
      const pause = await admin('POST', `/promotions/${promoId}/pause`, {});
      check('promotions', 'pausing it in Promotions is refused', pause.status === 400, `${pause.status} ${pause.message}`);
    }

    // ── C. Codes ──
    const A = await customer('Amina', { noAddress: true });
    let codeA;
    {
      const mine = await A.api('GET', '/referral');
      codeA = mine.json?.data?.code;
      check('code', 'customer gets a code JDC + 6', /^JDC[A-Z2-9]{6}$/.test(codeA || ''), codeA);
      const again = await A.api('GET', '/referral');
      check('code', 'the code stays the same', again.json?.data?.code === codeA);
      check('code', 'share link and message use the code', again.json.data.link.endsWith(`/invite/${codeA}`) && again.json.data.shareMessage.includes(codeA), again.json.data.shareMessage);
      const ok = await pub('GET', `/referral/check?code=${codeA.toLowerCase()}`);
      check('code', 'public check: valid, any letter case, inviter first name only', ok.json?.data?.valid === true && ok.json.data.inviterFirstName === 'Amina' && !JSON.stringify(ok.json.data).includes('Tester'), JSON.stringify(ok.json?.data));
      const unknown = await pub('GET', '/referral/check?code=JDCZZZZZZ');
      check('code', 'unknown code: not valid', unknown.json?.data?.valid === false);
      const junk = await pub('GET', '/referral/check?code=hello');
      check('code', 'wrong shape: not valid', junk.json?.data?.valid === false);
      const empty = await pub('GET', '/referral/check?code=');
      check('code', 'empty code: 400', empty.status === 400);
      const coupon = await admin('POST', '/promotions', {
        name: `${PREFIX} ${RUN} clash`, benefitType: 'basket_discount', discountMode: 'amount', discountValue: 1, currency: 'GBP',
        activationType: 'coupon_required', visibility: 'private_code', couponCodes: [{ code: codeA }],
      });
      check('code', 'a Promotions code equal to a referral code is refused', coupon.status === 400 && /referral code/.test(coupon.message), `${coupon.status} ${coupon.message}`);
    }

    // ── D. Sign-up with a code (email + OTP) ──
    let F1;
    {
      const email = `qa-ref-${RUN}-signup@example.test`;
      const badCode = await pub('POST', '/registerCustomer', {
        firstName: 'Bilal', lastName: 'Tester', email, password: 'Test1234!', confirmPassword: 'Test1234!',
        phoneNum: `79${RUN.padStart(8, '0')}`.slice(0, 10), countryCode: '+44', referralCode: 'JDCZZZZZZ',
      });
      check('signup', 'unknown referral code: sign-up refused, no account made', badCode.status === 400 && !(await models.users.count({ where: { email } })), `${badCode.status} ${badCode.message}`);
      const reg = await pub('POST', '/registerCustomer', {
        firstName: 'Bilal', lastName: 'Tester', email, password: 'Test1234!', confirmPassword: 'Test1234!',
        phoneNum: `79${RUN.padStart(8, '0')}`.slice(0, 10), countryCode: '+44', referralCode: ` ${codeA.toLowerCase()} `,
      });
      check('signup', 'sign-up with a code accepted', reg.status === 200, `${reg.status} ${reg.message}`);
      const userId = reg.json?.data?.userId;
      let r = userId && (await referralOf(userId));
      check('signup', 'before the OTP: referral waits (unverified), not counted', r?.status === 'unverified');
      const ver = await pub('POST', '/verifyOTpSignUp', { otpId: reg.json?.data?.otpId, OTP: '5678', userId, deviceId: crypto.randomUUID() });
      r = userId && (await referralOf(userId));
      check('signup', 'after the OTP: referral active with a 30-day end', ver.status === 200 && r?.status === 'active' && r.expiresAt && Math.round((new Date(r.expiresAt) - Date.now()) / 86400000) === 30, `${ver.status} ${r?.status}`);
      const a = await models.addressDb.findByPk(ADDRESS_ID);
      const addr = await models.addressDb.create({ userId, streetAddress: 'Signup QA Road, London', lat: Number(a.lat) - 0.0002, lng: a.lng });
      await session(`u${userId}`, userId);
      F1 = { id: userId, addressId: addr.id, api: as(`u${userId}`) };
      const view = await F1.api('GET', '/referral');
      check('signup', 'friend sees who invited them and the offer', view.json?.data?.invitedBy?.name === 'Amina' && view.json.data.invitedBy.status === 'ready', JSON.stringify(view.json?.data?.invitedBy));
      const offers = (await F1.api('GET', `/promotions/offers?zoneId=${zoneId}`)).json?.data || [];
      check('signup', 'friend sees the referral offer in offers', offers.some((o) => (o.id || o.promotionId) === promoId), offers.map((o) => o.name || o.label).join(' | '));
      const self = await A.api('POST', '/referral/apply', { code: codeA });
      check('link', 'own code refused', self.status === 400 && /own referral code/.test(self.message), `${self.status} ${self.message}`);
      const twice = await F1.api('POST', '/referral/apply', { code: codeA });
      check('link', 'same code again: no error, still one referral', twice.status === 200 && (await models.customerReferral.count({ where: { refereeId: userId } })) === 1, `${twice.status} ${twice.message}`);
    }

    // ── E. Friend's first order gets £10; inviter gets £5 when delivered + paid ──
    let f1Booking;
    {
      const b = await book(F1, 'friend first order');
      f1Booking = b.id;
      const hold = await models.promotionRedemption.findOne({ where: { bookingId: b.id, promotionId: promoId } });
      check('order', 'booking holds the referral offer by itself (no code typed)', hold?.status === 'RESERVED');
      const d = await shopAdds(F1, b.id);
      check('order', 'invoice £24: £10 off', discountOf(d) === 10, `£${discountOf(d)}`);
      const lines = JSON.stringify(d.promotionSummary || {});
      check('order', 'bill names the referral offer', /Referral discount/.test(lines), lines.slice(0, 300));
      check('reward', 'not paid / delivered yet: inviter has no credit', (await creditOf(A)) === 0);
      await payCash(F1, b.id);
      check('reward', 'paid but not delivered: still no credit', (await creditOf(A)) === 0);
      const dv = await deliver(b.id);
      check('reward', 'delivered + paid: inviter gets £5 credit', dv.status === 200 && (await creditOf(A)) === 5, `${dv.status} £${await creditOf(A)}`);
      const r = await referralOf(F1.id);
      check('reward', 'referral row: reward given, first order kept', r.rewardStatus === 'given' && r.firstBookingId === b.id && r.rewardEntryId);
      await deliver(b.id).catch(() => {});
      await require('../services/referrals/referralService').sweep();
      check('reward', 'delivered again + sweep: still £5 (once only)', (await creditOf(A)) === 5);
      const second = await book(F1, 'friend second order');
      const d2 = await shopAdds(F1, second.id);
      check('order', 'friend\'s second order: no referral discount', discountOf(d2) === 0, `£${discountOf(d2)}`);
      const v = await F1.api('GET', '/referral');
      check('order', 'friend view: offer used', v.json?.data?.invitedBy?.status === 'used', v.json?.data?.invitedBy?.status);
      await agent('POST', '/agentCancelBooking', { bookingId: second.id, reasonText: 'QA cancel' });
    }

    // ── F. Code box is for discount codes: a friend's code is sign-up only, never links ──
    let F2;
    {
      F2 = await customer('Chen');
      const ap = await F2.api('POST', '/applyCoupon', { code: codeA, zoneId, laundryCartAmount: 0 });
      check('checkout', 'referral code in the coupon box (applyCoupon): 400, sign-up only, not linked', ap.status === 400 && /when you sign up/.test(ap.message) && !(await referralOf(F2.id)), `${ap.status} ${ap.message}`);
      const vc = await validateCode(F2, codeA);
      check('checkout', 'referral code in the coupon box (validate-code): 400 REFERRAL_SIGNUP_ONLY, not linked', vc.status === 400 && vc.code === 'REFERRAL_SIGNUP_ONLY' && !(await referralOf(F2.id)), `${vc.status} ${vc.code} ${vc.message}`);
      const lower = await validateCode(F2, ` ${codeA.toLowerCase()} `);
      check('checkout', 'same code in lower case with spaces: also turned away', lower.status === 400 && lower.code === 'REFERRAL_SIGNUP_ONLY', `${lower.status} ${lower.code}`);
      const ev = await F2.api('POST', '/promotions/evaluate', { zoneId, items: [], couponCodes: [codeA] });
      check('checkout', 'evaluate with the code: no error, not linked', ev.status === 200 && !(await referralOf(F2.id)), `${ev.status} ${ev.message}`);
      const F2b = await customer('Chen B');
      const sneaky = await book(F2b, 'checkout code ignored', { couponCode: codeA });
      const sneakyHold = await models.promotionRedemption.count({ where: { bookingId: sneaky.id, promotionId: promoId } });
      check('checkout', 'order sent with the code anyway: placed, code dropped, no referral, no offer', Boolean(sneaky.id) && !(await referralOf(F2b.id)) && sneakyHold === 0, `${sneaky.id} holds=${sneakyHold}`);
      await agent('POST', '/agentCancelBooking', { bookingId: sneaky.id, reasonText: 'QA cancel' });

      // Linked the allowed way (Refer a friend), the offer applies by itself, no code needed.
      const link = await F2.api('POST', '/referral/apply', { code: codeA });
      check('checkout', 'Refer a friend still links a new customer', link.status === 200 && (await referralOf(F2.id))?.source === 'app', `${link.status} ${link.message}`);
      const own = await validateCode(F2, codeA);
      check('checkout', 'linked friend typing the same code: told it applies by itself', own.status === 400 && own.code === 'REFERRAL_ALREADY_ON_ACCOUNT' && /no code needed/.test(own.message), `${own.status} ${own.code} ${own.message}`);
      const b = await book(F2, 'linked first order');
      const hold = await models.promotionRedemption.findOne({ where: { bookingId: b.id, promotionId: promoId } });
      check('checkout', 'first order without a code: referral offer held', hold?.status === 'RESERVED' && !hold.couponCodeId, `${hold?.status} ${hold?.couponCodeId}`);
      const d = await shopAdds(F2, b.id);
      check('checkout', 'invoice: £10 off', discountOf(d) === 10, `£${discountOf(d)}`);
      await payCash(F2, b.id);
      await deliver(b.id);
      check('reward', 'second friend: inviter now £10 credit', (await creditOf(A)) === 10, `£${await creditOf(A)}`);
      const v = await A.api('GET', '/referral');
      check('customer', 'inviter view: 2 friends, £10 earned, names shortened', v.json.data.stats.friends === 2 && v.json.data.stats.earned === 10 && v.json.data.friends.every((f) => /^[A-Z][a-z]+ T\.$/.test(f.name)), JSON.stringify(v.json.data.stats));
      const vv = await validateCode(F2, codeA);
      check('checkout', 'after the first order the code box says first order only', vv.status === 400 && /first order/.test(vv.message), `${vv.status} ${vv.message}`);
    }

    // ── G. Reward limit per inviter (2) ──
    {
      const F3 = await customer('Dara');
      const ap = await F3.api('POST', '/referral/apply', { code: codeA });
      check('link', 'new customer adds a code in the app', ap.status === 200 && (await referralOf(F3.id))?.source === 'app', `${ap.status} ${ap.message}`);
      const b = await book(F3, 'over the limit');
      const d = await shopAdds(F3, b.id);
      check('limit', 'friend still gets the discount', discountOf(d) === 10);
      await payCash(F3, b.id);
      await deliver(b.id);
      const r = await referralOf(F3.id);
      check('limit', 'inviter over the limit: no 3rd reward, marked capped', r.rewardStatus === 'capped' && (await creditOf(A)) === 10, `${r.rewardStatus} £${await creditOf(A)}`);
    }

    // ── H. Negative links ──
    {
      const old = await customer('Eve');
      await models.users.update({ createdAt: new Date(Date.now() - 40 * 86400000) }, { where: { id: old.id } });
      const late = await old.api('POST', '/referral/apply', { code: codeA });
      check('link', 'joined 40 days ago: too late', late.status === 400 && /within 30 days/.test(late.message), `${late.status} ${late.message}`);

      const ordered = await customer('Femi');
      await book(ordered, 'before code');
      const notNew = await ordered.api('POST', '/referral/apply', { code: codeA });
      check('link', 'customer with an order: refused', notNew.status === 400 && /new customers/.test(notNew.message), `${notNew.status} ${notNew.message}`);

      const B = await customer('Gul');
      const codeB = (await B.api('GET', '/referral')).json.data.code;
      const other = await F2.api('POST', '/referral/apply', { code: codeB });
      check('link', 'already referred: a second code is refused', other.status === 400 && /already used a referral code/.test(other.message), `${other.status} ${other.message}`);

      const blocked = await customer('Hana');
      const codeBlocked = (await blocked.api('GET', '/referral')).json.data.code;
      await models.users.update({ status: false }, { where: { id: blocked.id } });
      const H = await customer('Ian');
      const inactive = await H.api('POST', '/referral/apply', { code: codeBlocked });
      check('link', 'inviter blocked: code not valid', inactive.status === 400 && /not valid/.test(inactive.message), `${inactive.status} ${inactive.message}`);
      const noCode = await H.api('POST', '/referral/apply', { code: '' });
      check('link', 'empty code: 400', noCode.status === 400);
      const coupon = await validateCode(H, 'JDCZZZZZZ');
      check('checkout', 'unknown JDC-looking code in the code box: normal invalid-code answer', coupon.status === 400 && coupon.code !== 'REFERRAL_INVALID', `${coupon.status} ${coupon.message}`);
    }

    // ── I. Same phone as the inviter → admin review ──
    let FR;
    {
      FR = await customer('Jo', { phoneNum: A.user.phoneNum.replace(/^7/, '7'), countryCode: '+44' });
      await models.users.update({ phoneNum: A.user.phoneNum }, { where: { id: FR.id } }).catch(() => {});
      const same = await models.users.findByPk(FR.id);
      if (same.phoneNum !== A.user.phoneNum) {
        // Phone numbers are unique: use the inviter's email with a +tag instead (same mailbox).
        await models.users.update({ email: A.user.email.replace('@', '+friend@') }, { where: { id: FR.id } });
      }
      const ap = await FR.api('POST', '/referral/apply', { code: codeA });
      const r = await referralOf(FR.id);
      check('review', 'same phone / mailbox as the inviter: waits for an admin', ap.status === 200 && r.status === 'review' && r.riskFlags, `${ap.status} ${r?.status} ${r?.riskFlags}`);
      const offers = (await FR.api('GET', `/promotions/offers?zoneId=${zoneId}`)).json?.data || [];
      check('review', 'in review: no referral offer yet', !offers.some((o) => (o.id || o.promotionId) === promoId));
      const noNote = await admin('POST', `/referrals/${r.id}/review`, { decision: 'reject' });
      check('review', 'reject without a reason refused', noNote.status === 400, `${noNote.status} ${noNote.message}`);
      const badDecision = await admin('POST', `/referrals/${r.id}/review`, { decision: 'maybe' });
      check('review', 'unknown decision refused', badDecision.status === 400);
      const ok = await admin('POST', `/referrals/${r.id}/review`, { decision: 'approve', note: 'Checked: different people' });
      const r2 = await referralOf(FR.id);
      check('review', 'approved: active with a fresh 30 days', ok.status === 200 && r2.status === 'active' && r2.reviewedBy === ADMIN_ID, `${ok.status} ${r2.status}`);
      const offers2 = (await FR.api('GET', `/promotions/offers?zoneId=${zoneId}`)).json?.data || [];
      check('review', 'approved: friend sees the offer', offers2.some((o) => (o.id || o.promotionId) === promoId));
      const again = await admin('POST', `/referrals/${r.id}/review`, { decision: 'approve' });
      check('review', 'nothing left to review: 400', again.status === 400, `${again.status} ${again.message}`);

      const FX = await customer('Kim');
      await models.users.update({ email: A.user.email.replace('@', '+x@') }, { where: { id: FX.id } });
      await FX.api('POST', '/referral/apply', { code: codeA });
      const rx = await referralOf(FX.id);
      const rej = await admin('POST', `/referrals/${rx.id}/review`, { decision: 'reject', note: 'Same person' });
      const rx2 = await referralOf(FX.id);
      check('review', 'rejected: no offer, no reward', rej.status === 200 && rx2.status === 'rejected' && rx2.rewardStatus === 'none', `${rej.status} ${rx2.status}/${rx2.rewardStatus}`);
      const after = await validateCode(FX, codeA);
      check('review', 'rejected friend typing the code: told it can\'t be used', after.status === 400 && /can't be used/.test(after.message), `${after.status} ${after.message}`);
    }

    // ── M. Friend's first order goes to the inviter's own address → reward waits for an admin ──
    {
      const FM = await customer('Mo');
      const fmAddr = await models.addressDb.findByPk(FM.addressId);
      const mine = await models.addressDb.create({ userId: A.id, streetAddress: fmAddr.streetAddress, postalcode: fmAddr.postalcode, lat: fmAddr.lat, lng: fmAddr.lng });
      // The limit (2) is used up: give the inviter room for this one.
      await settings({ rewardMaxPerReferrer: 10 });
      await FM.api('POST', '/referral/apply', { code: codeA });
      const b = await book(FM, 'same address');
      await shopAdds(FM, b.id);
      await payCash(FM, b.id);
      await deliver(b.id);
      const r = await referralOf(FM.id);
      check('review', 'order at the inviter\'s address: reward waits for review', r.rewardStatus === 'review' && /same_address/.test(r.riskFlags || '') && (await creditOf(A)) === 10, `${r.rewardStatus} ${r.riskFlags} £${await creditOf(A)}`);
      const ok = await admin('POST', `/referrals/${r.id}/review`, { decision: 'approve', note: 'Flatmates, checked' });
      check('review', 'admin approves the reward: inviter gets £5', ok.status === 200 && (await referralOf(FM.id)).rewardStatus === 'given' && (await creditOf(A)) === 15, `${ok.status} £${await creditOf(A)}`);
      await mine.destroy();
    }

    // ── J. Refund of the friend's first order takes the reward back ──
    {
      await models.booking.update({ bookingStatusId: 21 }, { where: { id: f1Booking } });
      const res = await require('../services/referrals/referralService').onBookingRefunded(f1Booking);
      const r = await referralOf(F1.id);
      check('refund', 'friend\'s first order refunded: reward taken back', res?.rewardStatus === 'reversed' && r.rewardStatus === 'reversed' && (await creditOf(A)) === 10, `${res?.rewardStatus} £${await creditOf(A)}`);
      const res2 = await require('../services/referrals/referralService').onBookingRefunded(f1Booking);
      check('refund', 'refund handled again: nothing more taken', !res2 && (await creditOf(A)) === 10, `£${await creditOf(A)}`);
    }

    // ── K. Admin reports ──
    {
      const list = await admin('GET', `/referrals?search=${codeA}&limit=50`);
      const rows = list.json?.data?.rows || [];
      check('report', 'all referrals: every friend of the inviter listed', list.status === 200 && rows.length === 6, `${list.status} ${rows.length}`);
      const f1 = rows.find((x) => x.friend.id === F1.id);
      check('report', 'row: inviter, friend, first order, discount £10, reward reversed', f1 && f1.referrer.id === A.id && f1.firstOrder?.bookingId === f1Booking && f1.discount.given === 10 && f1.reward.status === 'reversed', JSON.stringify(f1 && { d: f1.discount, r: f1.reward.status }));
      const top = await admin('GET', `/referrals/referrers?search=${codeA}`);
      const ra = (top.json?.data?.rows || []).find((x) => x.referrerId === A.id);
      check('report', 'top referrers: friends 6, discount £40 on 4 orders, 2 rewards kept', ra && ra.friends === 6 && ra.discountGiven === 40 && ra.discountOrders === 4 && ra.rewardsGiven === 2, JSON.stringify(ra));
      const cust = await admin('GET', `/referrals/customer/${A.id}`);
      check('report', 'customer page: code + totals + friends', cust.json?.data?.code === codeA && cust.json.data.totals.friends === 6 && cust.json.data.friends.length === 6);
      const one = await admin('GET', `/referrals/${f1.id}`);
      check('report', 'one referral: full history (linked → activated → reward → reversed)', ['linked', 'activated', 'reward_given', 'reward_reversed'].every((a) => one.json?.data?.events?.some((e) => e.action === a)), (one.json?.data?.events || []).map((e) => e.action).join(','));
      const sum = await admin('GET', '/referrals/summary');
      check('report', 'summary totals', sum.status === 200 && sum.json.data.totals.friends >= 6 && sum.json.data.totals.discountGiven >= 40);
      const review = await admin('GET', '/referrals?progress=review');
      check('report', 'filter: waiting for review', review.status === 200 && (review.json.data.rows || []).every((x) => x.canReview));
      const missing = await admin('GET', '/referrals/99999999');
      check('report', 'unknown referral: 404', missing.status === 404);
    }

    // ── L. New offer values: friends keep the offer they joined with ──
    {
      const changed = await settings({ friendDiscountMode: 'percent', friendDiscountValue: 20, friendMaxDiscount: 15 });
      const newPromo = changed.json?.data?.settings?.promotionId;
      check('settings', 'new values: new offer, label "20% off … (up to £15)"', changed.status === 200 && newPromo !== promoId && changed.json.data.settings.friendOfferLabel === '20% off your first order of £20 or more (up to £15)', changed.json?.data?.settings?.friendOfferLabel);
      const FN = await customer('Lena');
      await FN.api('POST', '/referral/apply', { code: codeA });
      check('settings', 'new friend gets the new offer', (await referralOf(FN.id)).promotionId === newPromo);
      check('settings', 'earlier friend keeps the old offer', (await referralOf(FR.id)).promotionId === promoId);
      const offersOld = (await FR.api('GET', `/promotions/offers?zoneId=${zoneId}`)).json?.data || [];
      check('settings', 'earlier friend still sees £10 off', offersOld.some((o) => (o.id || o.promotionId) === promoId) && !offersOld.some((o) => (o.id || o.promotionId) === newPromo));
    }
  } finally {
    for (const r of rivals) {
      await models.promotion.update({ status: r.status }, { where: { id: r.id }, silent: true });
    }
    await settings({ enabled: false, changeNote: `${PREFIX} ${RUN} end` }).catch(() => {});
  }

  const failed = results.filter((ok) => !ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  await redis.quit();
  await models.sequelize.close();
  process.exit(failed ? 1 : 0);
}

async function validateCode(c, code) {
  return c.api('POST', '/promotions/validate-code', { code, zoneId });
}

main().catch(async (err) => {
  console.error('ERROR', err);
  process.exit(1);
});
