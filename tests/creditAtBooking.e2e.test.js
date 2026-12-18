'use strict';

/**
 * Customer credit used at booking (docs/CREDIT_AT_BOOKING.md), end to end through the real HTTP
 * endpoints of a LOCAL stack with Stripe TEST cards. Every amount that moves is read back from
 * Stripe, the order's bill and the credit ledger.
 *
 *   npm run test:credit-at-booking
 *
 * Needs: backend with PROMOTIONS_CHECKOUT_ENABLED=true, local MySQL + Redis, Stripe TEST key.
 * Leaves the test customer's credit at £0. Env as tests/cashbackCredit.e2e.test.js.
 */

require('dotenv').config();
const assert = require('assert');
const jwt = require('jsonwebtoken');
const { createClient } = require('redis');
const { Op } = require('sequelize');
const models = require('../models');
const { signAdminAccessToken } = require('../utils/adminJwt');
const { findZones } = require('../utils/findZones');
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);

const BASE = process.env.PROMO_TEST_BASE_URL || 'http://localhost:3010';
const ADMIN_ID = Number(process.env.PROMO_TEST_ADMIN_ID || 1);
const CUST_ID = Number(process.env.PROMO_E2E_CUSTOMER_ID || 3);
const ADDRESS_ID = Number(process.env.PROMO_E2E_ADDRESS_ID || 17);
const AGENT_ID = Number(process.env.PROMO_E2E_AGENT_ID || 44);
const PREFIX = 'QA-CREDITBOOK';
const RUN = Date.now() % 100000;

const results = [];
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const same = (a, b) => Math.abs(r2(a) - r2(b)) < 0.005;
function check(area, name, ok, detail = '') {
  results.push(Boolean(ok));
  console.log(`${ok ? 'PASS' : 'FAIL'} [${area}] ${name}${detail ? ` — ${detail}` : ''}`);
}

const T = {};
async function call(method, url, body, who) {
  const res = await fetch(BASE + url, {
    method,
    headers: { 'content-type': 'application/json', accesstoken: T[who] },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, json, message: json?.message || json?.error || '' };
}
const admin = (m, u, b) => call(m, `/admin${u}`, b, 'admin');
const cust = (m, u, b) => call(m, `/customer${u}`, b, 'cust');
const agent = (m, u, b) => call(m, `/agent${u}`, b, 'agent');

let pausedPromos = []; let plainEarning = 0; let redis; let address; let zoneId; let shopId; let sc; let seq = 0;
async function session(kind, id) {
  const dv = `creditbook-e2e-${kind}`;
  if (kind === 'admin') {
    T[kind] = signAdminAccessToken({ id, email: `creditbook-${id}@local`, dvToken: dv, zoneId: '' });
    await redis.hSet(`tsh${id}`, { [dv]: T[kind] });
  } else {
    T[kind] = jwt.sign({ id, dvToken: dv, userTypeId: kind === 'agent' ? 3 : 2 }, process.env.JWT_ACCESS_SECRET, { expiresIn: '1h' });
    await redis.hSet(`id-${id}`, { [dv]: T[kind] });
  }
}

const dayPlus = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const age = () => models.sequelize.query(
  'UPDATE bookings SET createdAt = DATE_SUB(createdAt, INTERVAL 10 MINUTE) WHERE customerId = :id AND createdAt > DATE_SUB(UTC_TIMESTAMP(), INTERVAL 5 MINUTE)',
  { replacements: { id: CUST_ID } }
);
async function rawBook(tag, { paymentType = 'card', paymentMethodId = 'pm_card_visa', tipAmount = 0, couponCode } = {}) {
  return cust('POST', '/createBooking', {
    collectionDate: dayPlus(3), collectionTimeFrom: '09:00', collectionTimeTo: '11:00',
    deliveryDate: dayPlus(6), deliveryTimeFrom: '17:00', deliveryTimeTo: '19:00',
    frequency: 'Just Once',
    pickUpAddress: { lat: Number(address.lat), lng: Number(address.lng) },
    pickUpAddressId: address.id,
    dropOffSamePickUp: true,
    services: [{ serviceId: 2, categoryId: 1, subCategoryId: 1, items: 2 }],
    totalItems: 2, totalBags: 1, paymentType, tipAmount, couponCode,
    ...(paymentType === 'card' ? { paymentMethodId, stripeCustomerId: sc.id } : {}),
    driverInstruction: `${PREFIX} ${RUN} ${tag}`,
    driverInstructionOptions: 'Collect from me in person', driverInstructionOptions1: 'Deliver to me in person',
    timeZone: 'Europe/London',
  });
}
const rowOf = (tag) => models.booking.findOne({ where: { customerId: CUST_ID, driverInstruction: `${PREFIX} ${RUN} ${tag}` }, order: [['id', 'DESC']] });
async function book(tag, opts) {
  await age();
  const res = await rawBook(tag, opts);
  const row = await rowOf(tag);
  assert.ok(row && res.status < 300, `booking "${tag}": ${res.status} ${res.message}`);
  return { id: row.id, row, pay: (res.json.data || res.json).bookingPayment };
}
const billing = (id) => models.billingDetails.findOne({ where: { bookingId: id } });
const intentOf = async (id) => {
  const b = await models.booking.findByPk(id);
  return b.paymentIntentId ? stripe.paymentIntents.retrieve(b.paymentIntentId, { expand: ['latest_charge'] }) : null;
};
async function onTheWay(id) {
  await models.booking.update({ bookingStatusId: 3, laundryShopId: shopId, driverId: AGENT_ID, agentId: AGENT_ID }, { where: { id } });
  return agent('PATCH', `/agentBookingStatusOnTheWay/${id}`, {});
}
/** Standard Trousers £7.50 × n (+ Wool £9 × w). */
async function shopAdds(id, { standard = 2, wool = 1 } = {}) {
  await models.booking.update({ bookingStatusId: 8, laundryShopId: shopId }, { where: { id } });
  const services = [];
  if (standard) services.push({ serviceId: 2, categoryId: 1, subCategoryId: 1, items: standard });
  if (wool) services.push({ serviceId: 2, categoryId: 1, subCategoryId: 2, items: wool });
  const r = await agent('POST', '/AgentAddSerivces', { bookingId: id, services, timeZone: 'Europe/London' });
  assert.strictEqual(r.status, 200, `AgentAddSerivces: ${r.message}`);
  return detail(id);
}
const detail = async (id) => (await cust('GET', `/bookingDetailsById?bookingId=${id}`)).json?.data || {};
async function deliver(id) {
  await models.booking.update({ bookingStatusId: 14 }, { where: { id } });
  return agent('PATCH', `/bookingDeliverToCustomer/${id}`, { driverLat: Number(address.lat), driverLng: Number(address.lng), timeZone: 'Europe/London' });
}
const credit = async () => (await cust('GET', '/credit')).json?.data || {};
const bal = async () => Number((await credit()).balance);
async function setCredit(n) {
  const now = Number((await admin('GET', `/customerCredit/${CUST_ID}`)).json?.data?.balance || 0);
  const diff = r2(n - now);
  if (diff) {
    const r = await admin('POST', `/customerCredit/${CUST_ID}/adjust`, { amount: diff, reason: `${PREFIX} set` });
    assert.strictEqual(r.status, 200, `set credit: ${r.message}`);
  }
}
const lineOf = (d, key) => d.paymentSummary?.bill?.lines?.find((l) => l.key === key) || null;
const quote = async (tip = 0) => (await cust('GET', `/credit/booking-quote?zoneId=${zoneId}&tipAmount=${tip}`)).json?.data;

async function main() {
  assert.strictEqual(process.env.NODE_ENV, 'development', 'NODE_ENV must be development');
  assert.ok(/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE), 'local backend only');
  assert.ok(['127.0.0.1', 'localhost', '::1'].includes(String(models.sequelize.config.host)), 'local database only');
  assert.ok(String(process.env.STRIPE_SECRET_KEY || '').startsWith('sk_test_'), 'Stripe TEST key only');
  redis = createClient({ url: 'redis://127.0.0.1:6379' });
  await redis.connect();
  await session('admin', ADMIN_ID); await session('cust', CUST_ID); await session('agent', AGENT_ID);
  shopId = (await models.addressDb.findOne({ where: { userId: AGENT_ID }, attributes: ['id'] }))?.id;
  address = await models.addressDb.findByPk(ADDRESS_ID);
  zoneId = (await findZones(Number(address.lat), Number(address.lng)))?.[0]?.id;
  assert.ok(shopId && zoneId, 'test shop and zone');
  const stored = (await models.users.findByPk(CUST_ID, { attributes: ['stripeCustomerId'] })).stripeCustomerId;
  sc = stored ? { id: stored } : await stripe.customers.create({ name: 'QA credit at booking' });
  await setCredit(0);
  // Other automatic offers in the local data would change the bills: pause them for this run.
  const live = await models.promotion.findAll({ where: { status: 'active', visibility: 'public' }, attributes: ['id'] });
  pausedPromos = live.map((p) => p.id);
  if (pausedPromos.length) await models.promotion.update({ status: 'paused' }, { where: { id: pausedPromos } });

  // ── A. No credit: exactly as before ──
  const q0 = await quote();
  const TOTAL = q0.total;
  console.log(`zone ${zoneId}: minimum ${q0.minimumOrder} + fee ${q0.serviceFee} = ${TOTAL} ${q0.currency}`);
  {
    check('none', 'quote with no credit: the card pays all, no message', q0.creditUsed === 0 && same(q0.onCard, TOTAL) && q0.message === null);
    const b = await book('no credit');
    const pi = await intentOf(b.id);
    check('none', 'hold on the card = full amount', pi?.status === 'requires_capture' && same(pi.amount / 100, TOTAL), `${pi?.status} ${pi?.amount}`);
    const way = await onTheWay(b.id);
    check('none', 'driver sets off: full amount captured', way.status === 200 && same((await intentOf(b.id)).amount_received / 100, TOTAL), `${way.status} ${way.message}`);
    const d = await shopAdds(b.id, { standard: 4, wool: 1 });
    plainEarning = r2((await billing(b.id)).agentEarning);
    check('none', 'bill has no credit line', !lineOf(d, 'creditAtBooking') && lineOf(d, 'paidAtBooking')?.label === 'Paid at booking');
  }

  // ── B. Part credit, part card, all the way to delivery, then refunded ──
  {
    await setCredit(TOTAL - 10);
    const q = await quote();
    check('part', 'quote: credit first, card the rest, with a message', same(q.creditUsed, TOTAL - 10) && same(q.onCard, 10) && /your card pays/.test(q.message || ''), q.message);
    const b = await book('part');
    const pi = await intentOf(b.id);
    check('part', 'only £10 held on the card', pi?.status === 'requires_capture' && pi.amount === 1000, `${pi?.amount}`);
    check('part', 'booking answer says what each paid', same(b.pay?.creditUsed, TOTAL - 10) && same(b.pay?.onCard, 10) && same(b.pay?.total, TOTAL), JSON.stringify(b.pay));
    check('part', 'Stripe record carries the credit used', same(pi.metadata?.creditUsed, TOTAL - 10), pi.metadata?.creditUsed);
    const c = await credit();
    check('part', 'credit is held for the order, not spendable twice', same(c.balance, 0) && same(c.held, TOTAL - 10), `balance ${c.balance} held ${c.held}`);
    check('part', 'stored on the bill', same((await billing(b.id)).creditAtBooking, TOTAL - 10));
    const way = await onTheWay(b.id);
    const cap = await intentOf(b.id);
    check('part', 'driver sets off: £10 captured, not more', way.status === 200 && cap.status === 'succeeded' && cap.amount_received === 1000, `${way.status} ${cap.status} ${cap.amount_received}`);
    const again = await onTheWay(b.id);
    check('part', 'set off again: nothing charged twice', again.status === 200 && (await intentOf(b.id)).amount_received === 1000, again.message);
    const d = await shopAdds(b.id, { standard: 4, wool: 1 }); // £39 laundry
    const due = Number(d.paymentSummary.amountDueNow);
    check('part', 'bill: laundry + fee − what was paid at booking (credit + card)', same(due, 39 + q.serviceFee - TOTAL), `due ${due}`);
    check('part', 'bill lines name the credit and the card', same(lineOf(d, 'creditAtBooking')?.amount, TOTAL - 10) && same(lineOf(d, 'paidAtBooking')?.amount, 10) && lineOf(d, 'paidAtBooking').label === 'Paid by card at booking', JSON.stringify(d.paymentSummary.bill.lines.map((l) => [l.label, l.amount])));
    check('part', 'credit is not counted again as a discount', same(d.paymentSummary.orderSummary.discount, 0));
    const { attemptInvoiceCardCharge } = require('../services/Agent/invoiceAutoChargeService');
    const ch = await attemptInvoiceCardCharge(b.id);
    const list = await stripe.paymentIntents.list({ customer: sc.id, limit: 20 });
    const onCard = r2(list.data.filter((p) => String(p.metadata?.bookingId) === String(b.id)).reduce((n, p) => n + (p.amount_received || 0), 0) / 100);
    check('part', 'the rest is charged to the card once', ch?.ok && same(onCard, 10 + due), `card total ${onCard}`);
    check('part', 'the shop earns the same as without credit', same((await billing(b.id)).agentEarning, plainEarning) && plainEarning > 0, `${(await billing(b.id)).agentEarning} vs ${plainEarning}`);
    await deliver(b.id);
    const entry = await models.customerCreditEntry.findOne({ where: { bookingId: b.id, type: 'SPEND', purpose: 'PREPAID' } });
    check('part', 'order paid: the credit is spent for good', entry?.status === 'COMMITTED', entry?.status);

    const pv = (await admin('GET', `/bookings/${b.id}/refund-preview`)).json?.data;
    check('refund', 'refund preview: card part only, credit named apart', pv && same(pv.refundableNow, 10 + due) && same(pv.credit?.onOrder, TOTAL - 10) && /not to the card/.test(pv.credit?.note || ''), `${pv?.refundableNow} ${pv?.credit?.note}`);
    const rf = await admin('POST', `/bookings/${b.id}/refund`, { mode: 'full', reason: 'QA full refund' });
    const refundRow = await models.bookingRefund.findOne({ where: { bookingId: b.id }, order: [['id', 'DESC']] });
    check('refund', 'full refund: card gets what the card paid', rf.status === 200 && same(refundRow.amount, 10 + due), `${rf.status} ${rf.message} ${refundRow?.amount}`);
    check('refund', 'and the credit comes back as credit, once', same(await bal(), TOTAL - 10) && same(refundRow.creditReturned, TOTAL - 10), `balance ${await bal()} row ${refundRow?.creditReturned}`);
    const second = await admin('POST', `/bookings/${b.id}/refund`, { mode: 'full', reason: 'QA again' });
    check('refund', 'a second refund is refused and gives nothing', second.status === 400 && /Nothing refundable/.test(second.message) && same(await bal(), TOTAL - 10), `${second.status} ${second.message}`);
  }

  // ── B2. Refunded in two parts ──
  {
    await setCredit(TOTAL - 10);
    const b = await book('two refunds');
    await onTheWay(b.id);
    const a = await admin('POST', `/bookings/${b.id}/refund`, { mode: 'partial', amount: 4, reason: 'QA part 1' });
    const pv = (await admin('GET', `/bookings/${b.id}/refund-preview`)).json?.data;
    check('refund', 'after £4 back, only £6 is left to refund and the credit stays used', a.status === 200 && same(pv.refundableNow, 6) && same(await bal(), 0), `${a.status} ${a.message} left ${pv?.refundableNow} balance ${await bal()}`);
    const z = await admin('POST', `/bookings/${b.id}/refund`, { mode: 'full', reason: 'QA part 2' });
    const pi = await intentOf(b.id);
    check('refund', 'the rest: £10 in all to the card, the credit to credit', z.status === 200 && pi.latest_charge.amount_refunded === 1000 && same(await bal(), TOTAL - 10), `${z.status} ${z.message} ${pi.latest_charge.amount_refunded} ${await bal()}`);
  }

  // ── C. Credit covers everything: no card payment at all ──
  {
    await setCredit(TOTAL + 10);
    const q = await quote();
    check('full', 'quote: nothing on the card, £10 left', same(q.onCard, 0) && same(q.creditLeft, 10), q.message);
    const b = await book('full');
    check('full', 'no Stripe hold is made', (await intentOf(b.id)) === null && same(b.pay?.onCard, 0));
    const dup = await rawBook('full');
    check('full', 'a double tap returns the same order, credit used once', (dup.json?.data || dup.json)?.bookingId === b.id && same(await bal(), 10), `${(dup.json?.data || dup.json)?.bookingId} vs ${b.id}, ${await bal()}`);
    const way = await onTheWay(b.id);
    const row = await models.booking.findByPk(b.id);
    check('full', 'driver can set off with no card charge', way.status === 200 && row.bookingStatusId === 4 && row.paymentConfirmed === true && !row.paymentIntentId, `${way.status} ${way.message}`);
    const d = await shopAdds(b.id, { standard: 2, wool: 1 }); // £24 laundry
    const left = 24 + q.serviceFee - TOTAL;
    check('full', 'the remaining credit pays the rest of the bill', same(d.paymentSummary.amountDueNow, Math.max(0, left - 10)) && same(d.paymentSummary.orderSummary.discount, Math.min(10, left)), `due ${d.paymentSummary.amountDueNow} discount ${d.paymentSummary.orderSummary.discount}`);
    check('full', 'bill: credit line, no card line', same(lineOf(d, 'creditAtBooking')?.amount, TOTAL) && !lineOf(d, 'paidAtBooking'));
    const pv = (await admin('GET', `/bookings/${b.id}/refund-preview`)).json?.data;
    check('full', 'refund is possible though no card paid', pv?.eligible === true && pv?.credit?.onlyCredit === true, JSON.stringify({ e: pv?.eligible, o: pv?.credit?.onlyCredit }));
    const rf = await admin('POST', `/bookings/${b.id}/refund`, { mode: 'full', reason: 'QA credit only' });
    const rr = await models.bookingRefund.findOne({ where: { bookingId: b.id } });
    check('full', 'refund gives all the credit back, card untouched', rf.status === 200 && same(await bal(), TOTAL + 10) && rr?.channel === 'credit' && same(rr.amount, 0), `${rf.status} ${rf.message} ${await bal()} ${rr?.channel}`);
  }

  // ── D. Stripe's smallest charge ──
  {
    await setCredit(r2(TOTAL - 0.1));
    const b = await book('tiny rest');
    const pi = await intentOf(b.id);
    check('minimum', 'never asks Stripe for less than 30p', pi?.amount === 30 && same(await bal(), 0.2), `${pi?.amount} left ${await bal()}`);
    await cust('POST', '/cancelBooking', { bookingId: b.id, reasonText: 'QA' });
  }

  // ── E. Cancelling ──
  {
    await setCredit(TOTAL - 10);
    const b = await book('cancel early');
    const r = await cust('POST', '/cancelBooking', { bookingId: b.id, reasonText: 'QA early' });
    const pi = await intentOf(b.id);
    check('cancel', 'before the driver sets off: hold released, all credit back', r.status === 200 && pi.status === 'canceled' && same(await bal(), TOTAL - 10), `${r.status} ${r.message} ${pi.status} ${await bal()}`);

    const dc = await detail(b.id);
    check('cancel', 'the message says the credit is back, in pounds', /^Booking cancelled\. £\d+\.\d\d is back in your credit\.$/.test(r.message), r.message);
    check('cancel', 'the cancelled order shows the credit as returned', same(dc.promotionSummary?.creditUsed?.returned, TOTAL - 10), JSON.stringify(dc.promotionSummary?.creditUsed));

    const b2 = await book('cancel captured');
    await onTheWay(b2.id);
    const r3 = await cust('POST', '/cancelBooking', { bookingId: b2.id, reasonText: 'QA late' });
    const o = r3.json?.data || {};
    const pi2 = await intentOf(b2.id);
    const refunded = (pi2.latest_charge?.amount_refunded || 0) / 100;
    const fee = Number(o.cancellationCharge) || 0;
    check('cancel', 'after it is taken: card + credit + fee add up to what was paid', r3.status === 200 && same(refunded + (await bal()) + fee, TOTAL) && same(refunded, o.refundToCard) && same(await bal(), o.creditReturned), `fee ${fee} card ${refunded} credit ${await bal()} ${r3.message}`);
    check('cancel', 'the card never gets more than the card paid', refunded <= 10.001, `${refunded}`);

    await setCredit(TOTAL - 10);
    const b4 = await book('admin cancel');
    await onTheWay(b4.id);
    const r4 = await admin('PATCH', `/editOrder/${b4.id}`, { bookingStatusId: 19 });
    const pi4 = await intentOf(b4.id);
    check('cancel', 'admin cancels: £10 to the card, credit to credit', r4.status === 200 && (pi4.latest_charge?.amount_refunded || 0) === 1000 && same(await bal(), TOTAL - 10), `${r4.status} ${r4.message} ${pi4.latest_charge?.amount_refunded} ${await bal()}`);

    await setCredit(TOTAL);
    const b5 = await book('admin cancel credit only');
    await onTheWay(b5.id);
    const r5 = await admin('PATCH', `/editOrder/${b5.id}`, { bookingStatusId: 19 });
    check('cancel', 'admin cancels an order only credit paid: all credit back', r5.status === 200 && same(await bal(), TOTAL) && (await models.booking.findByPk(b5.id)).bookingStatusId === 19, `${r5.status} ${r5.message} ${await bal()}`);
  }

  // ── F. Missed pickups ──
  {
    await setCredit(TOTAL - 10);
    const b = await book('missed');
    await onTheWay(b.id);
    const noShow = require('../services/Agent/noShowEnforcementService');
    for (const fee of [15]) {
      const attempt = await models.bookingAttempt.create({ bookingId: b.id, attemptType: 'pickup', attemptNumber: 3, status: 'failed', feeAmount: fee, feeCurrency: 'GBP', feeWaived: false, arrivedAt: new Date(), failedAt: new Date() });
      await models.booking.update({ bookingStatusId: 19 }, { where: { id: b.id } });
      const s = await noShow.settlePickupAttemptsExhausted({ bookingId: b.id, attemptId: attempt.id });
      check('missed', '£15 fee: £10 from the card, £5 from the credit, the rest of the credit back', same(s.refundAmount, 0) && same(s.creditReturned, TOTAL - 15) && same(await bal(), TOTAL - 15) && !s.errors.length, JSON.stringify({ r: s.refundAmount, c: s.creditReturned, e: s.errors }));
      const s2 = await noShow.settlePickupAttemptsExhausted({ bookingId: b.id, attemptId: attempt.id });
      check('missed', 'settling again changes nothing', same(await bal(), TOTAL - 15) && same(s2.creditReturned, 0), `${await bal()}`);
    }
  }

  // ── G. Declined card, cash, two orders at once ──
  {
    await setCredit(TOTAL - 10);
    await age();
    const r = await rawBook('declined', { paymentMethodId: 'pm_card_chargeCustomerFail' });
    const row = await rowOf('declined');
    check('declined', 'card refused: no order, credit back', r.status >= 400 && row?.bookingStatusId === 19 && same(await bal(), TOTAL - 10), `${r.status} ${r.message} ${await bal()}`);

    const cash = await book('cash', { paymentType: 'cash' });
    check('cash', 'cash order: no credit taken at booking', same(await bal(), TOTAL - 10) && cash.pay === null && same((await billing(cash.id)).creditAtBooking, 0));
    const dc = await shopAdds(cash.id);
    check('cash', 'cash order: credit comes off the bill as before', same(dc.paymentSummary.orderSummary.discount, TOTAL - 10), `${dc.paymentSummary.orderSummary.discount}`);
    await agent('POST', '/agentCancelBooking', { bookingId: cash.id, reasonText: 'QA' });

    await age();
    await Promise.all([rawBook('par a'), rawBook('par b', { tipAmount: 1 })]);
    const used = r2((await models.customerCreditEntry.sum('amount', { where: { customerId: CUST_ID, type: 'SPEND', status: 'HELD' } })) || 0);
    check('parallel', 'two orders together never use more than the customer has', same(-used + (await bal()), TOTAL - 10) && (await bal()) >= 0, `held ${-used} balance ${await bal()}`);
    for (const t of ['par a', 'par b']) { const x = await rowOf(t); if (x) await cust('POST', '/cancelBooking', { bookingId: x.id, reasonText: 'QA' }); }
  }

  // ── H. Paid bill goes up afterwards ──
  {
    await setCredit(TOTAL - 10);
    const b = await book('reprice');
    await onTheWay(b.id);
    const d = await shopAdds(b.id, { standard: 4, wool: 1 });
    const { attemptInvoiceCardCharge } = require('../services/Agent/invoiceAutoChargeService');
    await attemptInvoiceCardCharge(b.id);
    const plan = await require('../services/payments/repriceSettlementService').planAfterReprice(b.id, d.paymentSummary);
    check('reprice', 'same price again: nothing more is due (credit counts as paid)', plan.action === 'keep_paid', `${plan.action} held ${plan.held} required ${plan.required}`);
    const up = JSON.parse(JSON.stringify(d.paymentSummary)); up.orderSummary.totalOrderAmount += 5;
    const plan2 = await require('../services/payments/repriceSettlementService').planAfterReprice(b.id, up);
    check('reprice', '£5 dearer: only £5 is due', plan2.action === 'balance_due' && same(plan2.due, 5), `${plan2.action} ${plan2.due}`);
    await admin('POST', `/bookings/${b.id}/refund`, { mode: 'full', reason: 'QA end' });
  }

  // ── I. £30 offer on minimum orders: what was already paid goes back where it came from ──
  {
    await setCredit(0);
    const mk = await admin('POST', '/promotions', { name: `${PREFIX} ${RUN} 30 off`, visibility: 'private_code', currency: 'GBP', perCustomerLimit: null, zoneScopeMode: 'all', benefitType: 'fixed_amount_discount', discountMode: 'amount', discountValue: 30 });
    const id = mk.json?.data?.id;
    const code = `QCB${RUN}`;
    const cp = await admin('POST', `/promotions/${id}/coupons`, { code });
    const pub = await admin('POST', `/promotions/${id}/publish`, {});
    check('offer', 'test offer made', mk.status === 201 && cp.status < 300 && pub.status === 200, `${mk.status} ${mk.message} ${cp.status} ${cp.message} ${pub.status} ${pub.message}`);
    const { attemptInvoiceCardCharge } = require('../services/Agent/invoiceAutoChargeService');
    const bps = require('../services/promotions/bookingPromotionService');
    // Every committed offer on the order (another local test run may add its own offer).
    const leftoverOf = async (bid) => (await models.promotionRedemption.findAll({ where: { bookingId: bid, status: 'COMMITTED' } }))
      .reduce((s, r) => s + Number(r.fullDiscountAmount || 0) - Number(r.discountAmount || 0), 0);
    const refundsOf = (bid) => models.bookingRefund.findAll({ where: { bookingId: bid, idempotencyKey: { [Op.like]: 'offer-leftover-%' } } });

    // I1. Card only: the leftover goes back to the card, nothing to credit.
    const one = await book('offer card', { couponCode: code });
    await onTheWay(one.id);
    const d1 = await shopAdds(one.id, { standard: 2, wool: 0 });
    check('offer card', 'the bill note says it goes back to the card', /was already paid, so it goes back when the order is completed: .*to your card\./.test(d1.paymentSummary.bill?.note || '') && !/to your credit/.test(d1.paymentSummary.bill?.note || ''), d1.paymentSummary.bill?.note);
    await attemptInvoiceCardCharge(one.id).catch(() => null);
    await deliver(one.id);
    await bps.settleForBooking(one.id);
    const left1 = r2(await leftoverOf(one.id));
    const rf1 = await refundsOf(one.id);
    check('offer card', 'leftover refunded to the card, once', left1 > 0 && rf1.length === 1 && same(rf1[0].amount, left1) && rf1[0].status === 'succeeded', `leftover ${left1} refunds ${rf1.map((r) => `${r.amount} ${r.status}`)}`);
    const creditBackOf = (bid) => models.customerCreditEntry.findAll({ where: { bookingId: bid, type: 'ADJUST', idempotencyKey: { [Op.like]: 'discount-credit-%' } } });
    check('offer card', 'no credit made from it', (await creditBackOf(one.id)).every((e) => !/^Credit back/.test(e.description || '')) , `${(await creditBackOf(one.id)).map((e) => e.description)}`);
    await bps.settleClosedBookings();
    await bps.issueDiscountCreditForBooking(one.id);
    check('offer card', 'running again refunds nothing more', (await refundsOf(one.id)).length === 1);
    const net1 = r2(TOTAL - left1);

    // I2. Credit + card at booking: the card part back to the card first, the rest to credit.
    await setCredit(TOTAL - 10);
    const two = await book('offer credit+card', { couponCode: code });
    check('offer credit+card', 'booking: credit and card both paid', same(two.pay.creditUsed, TOTAL - 10) && same(two.pay.onCard, 10), `credit ${two.pay.creditUsed} card ${two.pay.onCard}`);
    await onTheWay(two.id);
    const d2 = await shopAdds(two.id, { standard: 2, wool: 0 });
    await attemptInvoiceCardCharge(two.id).catch(() => null);
    await deliver(two.id);
    await bps.settleForBooking(two.id);
    const left2 = r2(await leftoverOf(two.id));
    const rf2 = await refundsOf(two.id);
    const cardBack = r2(Math.min(10, left2));
    const creditBack = r2(left2 - cardBack);
    check('offer credit+card', 'bill note splits card and credit', new RegExp(creditBack > 0 ? `£${cardBack.toFixed(2)} to your card and £${creditBack.toFixed(2)} to your credit` : `: £${cardBack.toFixed(2)} to your card\\.`).test(d2.paymentSummary.bill?.note || ''), d2.paymentSummary.bill?.note);
    check('offer credit+card', `card gets its £${cardBack} back`, rf2.length === 1 && same(rf2[0].amount, cardBack), `${rf2.map((r) => r.amount)}`);
    const cb2 = (await creditBackOf(two.id)).reduce((s, e) => s + Number(e.amount), 0);
    check('offer credit+card', `£${creditBack} back to credit`, same(cb2, creditBack), `£${cb2}`);
    check('offer credit+card', 'customer pays the same as the card-only order', same(TOTAL - cardBack - creditBack, net1), `${TOTAL - cardBack - creditBack} vs ${net1}`);

    // I3. Cash: nothing was paid before, the offer comes off the bill, no credit, no refund.
    await setCredit(0);
    const three = await book('offer cash', { paymentType: 'cash', couponCode: code });
    await onTheWay(three.id);
    const d3 = await shopAdds(three.id, { standard: 2, wool: 0 });
    const due3 = Number(d3.paymentSummary.amountDueNow);
    check('offer cash', 'cash pays the same as card after the offer', same(due3, net1), `due ${due3} vs card ${net1}`);
    check('offer cash', 'cash bill says nothing goes back', !/goes back/.test(d3.paymentSummary.bill?.note || ''), d3.paymentSummary.bill?.note);
    const paid = await agent('POST', '/recordCashPayment', { bookingId: three.id, amountCollected: due3 });
    await deliver(three.id);
    await bps.settleForBooking(three.id);
    check('offer cash', 'no credit and no refund', paid.status === 200 && (await creditBackOf(three.id)).length === 0 && (await refundsOf(three.id)).length === 0, `${paid.status} ${paid.message}`);
    await admin('POST', `/promotions/${id}/archive`, {});
  }
}

async function cleanup() {
  if (pausedPromos.length) await models.promotion.update({ status: 'active' }, { where: { id: pausedPromos } });
  await models.booking.update(
    { bookingStatusId: 19 },
    { where: { customerId: CUST_ID, driverInstruction: { [Op.like]: `${PREFIX} ${RUN}%` }, bookingStatusId: { [Op.notIn]: [17, 19, 21] } } }
  );
  await require('../services/promotions/bookingPromotionService').settleClosedBookings();
  await setCredit(0);
  if (redis) {
    await redis.hDel(`tsh${ADMIN_ID}`, 'creditbook-e2e-admin');
    await redis.hDel(`id-${CUST_ID}`, 'creditbook-e2e-cust');
    await redis.hDel(`id-${AGENT_ID}`, 'creditbook-e2e-agent');
    await redis.quit();
  }
}

main()
  .catch((err) => { console.error('SCRIPT ERROR', err); results.push(false); })
  .finally(async () => {
    await cleanup().catch((e) => { console.error('cleanup', e.message); results.push(false); });
    const passed = results.filter(Boolean).length;
    console.log(`\n${passed}/${results.length} passed`);
    await models.sequelize.close();
    process.exit(passed === results.length && results.length > 0 ? 0 : 1);
  });
