'use strict';

/**
 * Stripe's fee on card payments, on a real (local) database with made-up Stripe pages:
 * matched to the right order, stored once, never given back by a refund, and taken off
 * what admin keeps. Stripe itself is not called. Makes its own rows and removes them.
 */
require('dotenv').config();
const assert = require('assert');
const models = require('../models');
const fees = require('../services/payments/stripeFeeService');
const earnings = require('../services/Admin/adminEarningsService');

const { booking, stripeFee, sequelize } = models;
const TAG = `test${Date.now()}`;

(async () => {
  if (process.env.NODE_ENV === 'production') throw new Error('Local databases only');
  const { COLLECTED } = require('../constants/bookingStatusIds');
  const made = [];
  const copy = async (template, over) => {
    const raw = template.get({ plain: true });
    delete raw.id;
    const row = await booking.create({ ...raw, ...over });
    made.push(row.id);
    return row;
  };
  try {
    const template = await booking.findOne({ where: { laundryShopId: { [models.Sequelize.Op.ne]: null } }, order: [['id', 'DESC']] });
    const day = '2031-03-04'; // a day no other order has
    const base = { collectionDate: day, laundryShopId: template.laundryShopId, zoneId: template.zoneId, paymentIntentId: null };
    const paid = await copy(template, { ...base, orderTrackId: `${TAG}-A`, bookingStatusId: COLLECTED[0], orderAmount: 50, minimumOrderAmount: 0 });
    const cancelled = await copy(template, { ...base, orderTrackId: `${TAG}-B`, bookingStatusId: 19, paymentIntentId: `pi_${TAG}_B` });
    await models.billingDetails.create({ bookingId: paid.id, categoryCharge: 45, serviceCharge: 5, total: 50, zoneAdminCommission: 9, agentEarning: 36, paymentStatus: 'paid' });

    const now = Math.floor(Date.now() / 1000);
    const txn = (id, type, amount, fee, source, ago = 0) => ({ id: `txn_${TAG}_${id}`, type, amount, fee, net: amount - fee, currency: 'gbp', created: now - ago, source });
    const chargeA = txn('A', 'charge', 5000, 178, { object: 'charge', payment_intent: `pi_${TAG}_A`, metadata: { bookingId: String(paid.id), orderTrackId: `${TAG}-A`, chargeType: 'delivery_balance' } }, 100);
    const chargeB = txn('B', 'charge', 2699, 105, { object: 'charge', payment_intent: `pi_${TAG}_B`, metadata: {} }, 90);
    const refundB = txn('Br', 'refund', -2699, 0, { object: 'refund', payment_intent: `pi_${TAG}_B`, metadata: {} }, 50);
    // Same Stripe account used by another database: the id exists here, the order number differs.
    const stranger = txn('X', 'charge', 9900, 300, { object: 'charge', payment_intent: `pi_${TAG}_X`, metadata: { bookingId: String(paid.id), orderTrackId: 'other-1' } }, 40);
    const payout = txn('P', 'payout', -50000, 0, { object: 'payout' }, 30);

    // Two pages, newest first, like Stripe.
    const pages = { first: { has_more: true, data: [payout, stranger, refundB] }, second: { has_more: false, data: [chargeB, chargeA] } };
    const asked = [];
    const listPage = async (p) => { asked.push(p); return p.starting_after ? pages.second : pages.first; };
    const r = await fees.sync({ listPage });
    assert.deepEqual(r, { read: 5, stored: 3 });
    assert.equal(asked[1].starting_after, refundB.id);

    await fees.sync({ listPage });
    assert.equal(await stripeFee.count({ where: { bookingId: made } }), 3, 'a second run stores nothing twice');
    assert.ok(asked[2].created.gte <= now - 3000, 'the next run reads again from a little before the last one');

    const b = await fees.forBooking(cancelled.id);
    assert.equal(b.total, 1.05, 'the refund did not give the fee back');
    assert.deepEqual(b.rows.map((x) => [x.label, x.amount, x.fee]), [['Card payment', 26.99, 1.05], ['Refund', -26.99, 0]]);
    const a = await fees.forBooking(paid.id);
    assert.deepEqual(a.rows.map((x) => [x.label, x.fee]), [['Balance payment', 1.78]]);
    assert.deepEqual((await fees.forBooking(2147483000)).rows, []);

    const query = { period: 'custom', startDate: day, endDate: day };
    const all = await earnings.listByShop(query);
    assert.equal(all.shops.length, 1);
    const shop = all.shops[0];
    assert.equal(shop.stripeFee, 1.78);
    assert.equal(shop.adminNet, Math.round((shop.adminTotal - 1.78) * 100) / 100);
    assert.equal(all.totals.stripeFees, 2.83);
    assert.equal(all.totals.stripeFeesOther, 1.05, 'the cancelled order cost its fee');
    assert.equal(all.totals.adminNet, Math.round((all.totals.adminTotal - 2.83) * 100) / 100);
    assert.equal((await earnings.listByShop(query, { zoneId: paid.zoneId })).totals.stripeFees, 2.83);

    const info = await models.bussinessInformation.findOne({ where: { shopAddressId: template.laundryShopId } });
    if (info) {
      const one = await earnings.forShop(info.id, query);
      assert.equal(one.totals.stripeFees, 2.83);
      assert.equal(one.totals.stripeFeesOther, 1.05);
      assert.equal(one.totals.shopNet, shop.shopNet, 'the shop share is not touched');
      assert.equal(one.orders.find((o) => o.id === paid.id).stripeFee, 1.78);
    }
    console.log('stripeFees.db.test.js: all assertions passed');
  } finally {
    await stripeFee.destroy({ where: { bookingId: made } });
    await models.billingDetails.destroy({ where: { bookingId: made }, force: true });
    await booking.destroy({ where: { id: made }, force: true });
    await sequelize.close();
  }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
