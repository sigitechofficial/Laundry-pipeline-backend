'use strict';

/**
 * An admin adds items to a booked order (PATCH /admin/editOrder) and the promotions for
 * those items apply: automatic ones by themselves, code ones with their code.
 * Through the real HTTP endpoints of a LOCAL stack.
 *
 *   PROMO_TEST_BASE_URL=http://localhost:3010 npm run test:admin-edit-auto-promo
 *
 * Needs the backend with PROMOTIONS_CHECKOUT_ENABLED=true, local MySQL + Redis.
 * Creates cash bookings for the test customer marked "QA-EDIT-AUTO".
 * Env: PROMO_E2E_CUSTOMER_ID (3), PROMO_E2E_ADDRESS_ID (17), PROMO_E2E_AGENT_ID (44).
 */

require('dotenv').config();
const assert = require('assert');
const jwt = require('jsonwebtoken');
const { createClient } = require('redis');
const { Op } = require('sequelize');
const models = require('../models');
const { signAdminAccessToken } = require('../utils/adminJwt');

const BASE = process.env.PROMO_TEST_BASE_URL || 'http://localhost:3010';
const ADMIN_ID = Number(process.env.PROMO_TEST_ADMIN_ID || 1);
const CUST_ID = Number(process.env.PROMO_E2E_CUSTOMER_ID || 3);
const ADDRESS_ID = Number(process.env.PROMO_E2E_ADDRESS_ID || 17);
const AGENT_ID = Number(process.env.PROMO_E2E_AGENT_ID || 44);
const PREFIX = 'QA-EDIT-AUTO';
const RUN = Date.now() % 100000;
const JACKETS = 3; // category; item 41 is in it, item 1 (trousers) is not

let failed = 0;
function check(name, ok, detail = '') {
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}

const T = {};
async function call(method, url, body, who) {
  const res = await fetch(BASE + url, {
    method,
    headers: { 'content-type': 'application/json', accesstoken: T[who] },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json, message: json?.message || json?.error || '' };
}
const admin = (m, u, b) => call(m, `/admin${u}`, b, 'admin');

let seq = 0;
async function promo(body) {
  seq += 1;
  const c = await admin('POST', '/promotions', {
    visibility: 'public', currency: 'GBP', perCustomerLimit: null, zoneScopeMode: 'all',
    benefitType: 'category_discount', targetType: 'category', targetIds: [JACKETS],
    discountMode: 'amount', discountValue: 5, ...body, name: `${PREFIX} ${seq} ${body.name}`,
  });
  assert.strictEqual(c.status, 201, `create "${body.name}": ${c.message}`);
  const p = await admin('POST', `/promotions/${c.json.data.id}/publish`, {});
  assert.strictEqual(p.status, 200, `publish "${body.name}": ${p.message}`);
  return p.json.data;
}
const archive = (p) => admin('POST', `/promotions/${p.id}/archive`, {});

const dayPlus = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
let address;
let shopId;

/** A booked order whose shop has billed two trousers. Other local offers it holds are taken off. */
async function order(tag) {
  await models.sequelize.query(
    'UPDATE bookings SET createdAt = DATE_SUB(createdAt, INTERVAL 10 MINUTE) WHERE customerId = :id AND createdAt > DATE_SUB(UTC_TIMESTAMP(), INTERVAL 5 MINUTE)',
    { replacements: { id: CUST_ID } }
  );
  const marker = `${PREFIX} ${RUN} ${tag}`;
  const trousers = { serviceId: 2, categoryId: 1, subCategoryId: 1, items: 2 };
  const res = await call('POST', '/customer/createBooking', {
    collectionDate: dayPlus(3), collectionTimeFrom: '09:00', collectionTimeTo: '11:00',
    deliveryDate: dayPlus(6), deliveryTimeFrom: '17:00', deliveryTimeTo: '19:00',
    frequency: 'Just Once',
    pickUpAddress: { lat: Number(address.lat), lng: Number(address.lng) }, pickUpAddressId: address.id, dropOffSamePickUp: true,
    services: [trousers], totalItems: 2, totalBags: 1, paymentType: 'cash', tipAmount: 0,
    driverInstruction: marker, driverInstructionOptions: 'Collect from me in person', driverInstructionOptions1: 'Deliver to me in person',
    timeZone: 'Europe/London',
  }, 'cust');
  const row = await models.booking.findOne({ where: { customerId: CUST_ID, driverInstruction: marker }, order: [['id', 'DESC']], attributes: ['id'] });
  assert.ok(row, `booking "${tag}": ${res.status} ${res.message}`);
  for (const h of await models.promotionRedemption.findAll({ where: { bookingId: row.id, status: 'RESERVED' } })) {
    await admin('POST', `/orderPromotions/${row.id}/remove/${h.promotionId}`, { reason: 'test' });
  }
  await models.booking.update({ bookingStatusId: 8, laundryShopId: shopId }, { where: { id: row.id } });
  const a = await call('POST', '/agent/AgentAddSerivces', { bookingId: row.id, services: [trousers], timeZone: 'Europe/London' }, 'agent');
  assert.strictEqual(a.status, 200, `AgentAddSerivces: ${a.message}`);
  return row.id;
}

/** Edit order as the admin page sends it: every line, the saved ones with their id. */
async function edit(id, { trousers = 2, jackets = 0, ...extra } = {}) {
  const rows = await models.customerSelectedService.findAll({ where: { bookingId: id, status: true }, raw: true });
  const line = (categoryId, subCategoryId, items) => {
    const row = rows.find((r) => Number(r.subCategoryId) === subCategoryId);
    return items || row ? { ...(row ? { id: row.id, categoryCharge: row.categoryPrice } : {}), serviceId: 2, categoryId, subCategoryId, items, status: items > 0 } : null;
  };
  const r = await admin('PATCH', `/editOrder/${id}`, { services: [line(1, 1, trousers), line(JACKETS, 41, jackets)].filter(Boolean), ...extra });
  const [bill, promos] = await Promise.all([
    models.billingDetails.findOne({ where: { bookingId: id }, raw: true }),
    admin('GET', `/orderPromotions/${id}`),
  ]);
  return { ...r, added: r.json?.data?.promotionsAdded || [], discount: Number(bill?.discount || 0), promos: promos.json?.data };
}
const holds = (bookingId, promotionId) => models.promotionRedemption.findAll({ where: { bookingId, promotionId } });

async function main() {
  assert.strictEqual(process.env.NODE_ENV, 'development', 'NODE_ENV must be development');
  assert.ok(/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE), 'local backend only');
  assert.ok(['127.0.0.1', 'localhost', '::1'].includes(String(models.sequelize.config.host)), 'local database only');
  const redis = createClient({ url: 'redis://127.0.0.1:6379' });
  await redis.connect();
  T.admin = signAdminAccessToken({ id: ADMIN_ID, email: 'edit-auto@local', dvToken: 'edit-auto', zoneId: '' });
  await redis.hSet(`tsh${ADMIN_ID}`, { 'edit-auto': T.admin });
  for (const [who, id, userTypeId] of [['cust', CUST_ID, 2], ['agent', AGENT_ID, 3]]) {
    T[who] = jwt.sign({ id, dvToken: 'edit-auto', userTypeId }, process.env.JWT_ACCESS_SECRET, { expiresIn: '1h' });
    await redis.hSet(`id-${id}`, { 'edit-auto': T[who] });
  }
  shopId = (await models.addressDb.findOne({ where: { userId: AGENT_ID }, attributes: ['id'] }))?.id;
  address = await models.addressDb.findByPk(ADDRESS_ID);

  const mine = () => models.promotion.findAll({ where: { name: { [Op.like]: `${PREFIX}%` }, status: { [Op.ne]: 'archived' } } });
  for (const p of await mine()) await archive(p);
  try {
    const one = await order('added item');
    const two = await order('no promo item');
    const three = await order('code');
    const four = await order('paid');

    // The offer goes live after these orders were booked.
    const auto = await promo({ name: 'auto £5 jackets', activationType: 'automatic' });

    let r = await edit(one, { trousers: 3 });
    check('an item outside the offer brings nothing', r.status === 200 && !r.added.length && r.discount === 0, `£${r.discount}`);
    r = await edit(one, { trousers: 3, jackets: 1 });
    check('adding an item of the offer applies it', r.status === 200 && r.added[0]?.promotionId === auto.id && r.discount === 5, `£${r.discount}, added ${JSON.stringify(r.added)}`);
    r = await edit(one, { trousers: 3, jackets: 1 });
    check('saving again keeps one hold and the same discount', !r.added.length && r.discount === 5 && (await holds(one, auto.id)).length === 1, `£${r.discount}`);
    r = await edit(one, { trousers: 3, jackets: 0 });
    check('taking the item off takes the discount off', r.discount === 0, `£${r.discount}`);
    r = await edit(one, { trousers: 3, jackets: 2 });
    check('putting it back gives the discount again', r.discount > 0 && (await holds(one, auto.id)).length === 1, `£${r.discount}`);
    await admin('POST', `/orderPromotions/${one}/remove/${auto.id}`, { reason: 'test' });
    r = await edit(one, { trousers: 3, jackets: 3 });
    check('an offer the admin removed does not come back', !r.added.length && r.discount === 0, `£${r.discount}`);

    await admin('POST', `/promotions/${auto.id}/pause`, {});
    r = await edit(two, { jackets: 1 });
    check('a paused offer does not apply', r.status === 200 && !r.added.length && r.discount === 0, `£${r.discount}`);
    await archive(auto);

    const code = `QAEA${RUN}`;
    await promo({ name: 'code £6 jackets', activationType: 'coupon_required', discountValue: 6, couponCodes: [{ code }] });
    r = await edit(three, { jackets: 1 });
    check('a code offer never applies without its code', !r.added.length && r.discount === 0 && r.promos.codeBlocked === null, `£${r.discount}`);
    r = await edit(three, { jackets: 1, couponCode: code });
    check('its code applies in Edit order', r.status === 200 && r.json.data.couponAdded?.code === code && r.discount === 6, `${r.message} £${r.discount}`);
    const better = await promo({ name: 'auto £9 jackets', activationType: 'automatic', discountValue: 9 });
    r = await edit(three, { jackets: 2 });
    check('an automatic offer never pushes the code out', !r.added.length && !(await holds(three, better.id)).length && r.discount > 0, `£${r.discount}`);

    await models.billingDetails.update({ paymentStatus: 'Paid' }, { where: { bookingId: four } });
    r = await edit(four, { jackets: 1 });
    check('a paid bill gets no new offer, and says why no code', !r.added.length && r.discount === 0 && /already paid/.test(r.promos.codeBlocked || ''), r.promos.codeBlocked);
  } finally {
    for (const p of await mine()) await archive(p);
    await redis.quit();
  }
  console.log(failed ? `${failed} FAILED` : 'All passed');
}

main().then(() => process.exit(failed ? 1 : 0)).catch((err) => { console.error(err); process.exit(1); });
