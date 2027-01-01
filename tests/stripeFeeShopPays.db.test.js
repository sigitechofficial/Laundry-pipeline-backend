'use strict';

/**
 * Who ends up with the money of an order, to the penny (local database, made-up Stripe).
 *
 * The real services run: shop commission, admin refund, customer / admin cancel, three missed
 * pickups, customer fees, the Stripe fee read and the shop's fee. Stripe is replaced by an
 * in-memory account that takes 1.5% + 20p of each charge and never gives it back. For every
 * case: charged − refunded − Stripe's fee = shop + admin. Makes its own rows and removes them.
 *
 *   npm run test:stripe-fee-shop
 */
require('dotenv').config();
const assert = require('assert');

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const account = { intents: new Map(), txns: [] };
let tick = 0;
const nowSec = () => Math.floor(Date.now() / 1000) + (tick += 1);
const TAG = `sf${Date.now()}`;

function charge(b, amount, chargeType) {
  const id = `pi_${TAG}_${account.txns.length}`;
  const cents = Math.round(amount * 100);
  const fee = Math.round(cents * 0.015) + 20;
  const metadata = { bookingId: String(b.id), orderTrackId: b.orderTrackId, chargeType };
  account.intents.set(id, { id, status: 'succeeded', amount_received: cents, amount_refunded: 0, metadata });
  account.txns.unshift({ id: `txn_${id}`, type: 'charge', amount: cents, fee, net: cents - fee, currency: 'gbp', created: nowSec(), source: { object: 'charge', currency: 'gbp', payment_intent: id, metadata } });
  return id;
}

const stripe = require('../controllers/stripe');
stripe.getIntent = async (id) => account.intents.get(id) || null;
stripe.listPaymentIntentsForCustomer = async () => [...account.intents.values()];
stripe.updatePaymentIntentPresentation = async () => ({});
stripe.cancelPaymentIntent = async (id) => ({ id, status: 'canceled' });
stripe.chargeOffSession = async () => { throw new Error('no off-session charge expected'); };
stripe.refundPaymentIntent = async (id, amount) => {
  const pi = account.intents.get(id);
  const cents = Math.round(amount * 100);
  assert.ok(pi.amount_refunded + cents <= pi.amount_received, 'never refunds more than was charged');
  pi.amount_refunded += cents;
  account.txns.unshift({ id: `txn_re_${account.txns.length}_${id}`, type: 'refund', amount: -cents, fee: 0, net: -cents, currency: 'gbp', created: nowSec(), source: { object: 'refund', payment_intent: id, metadata: {} } });
  return { id: `re_${id}_${account.txns.length}`, status: 'succeeded', amount: cents };
};
const notification = require('../utils/notification');
notification.sendNotification = async () => ({ sent: true });
require('../helper/zeptomailApi').sendEmailViaAPI = async () => ({ ok: true });

const models = require('../models');
const fees = require('../services/payments/stripeFeeService');
const share = require('../services/payments/stripeFeeShopShare');
const walletService = require('../services/Agent/agentWalletService');
const invoiceManagementService = require('../services/Agent/invoiceManagementService');
const adminRefundService = require('../services/Admin/adminRefundService');
const cancelService = require('../services/Customer/cancelBookingService');
const noShow = require('../services/Agent/noShowEnforcementService');
const earnings = require('../services/Admin/adminEarningsService');
const runtimeSettings = require('../services/Admin/runtimeSettingsService');

const { booking, billingDetails, wallet, stripeFee, sequelize } = models;
const DAY = '2031-03-05';
const made = [];

(async () => {
  if (process.env.NODE_ENV === 'production') throw new Error('Local databases only');
  const settingWas = await runtimeSettings.getBoolean('stripeFeeShopPays');
  // The bill itself has its own tests; here every paid order has nothing left to pay.
  invoiceManagementService.getPaymentSummaryForBooking = async () => ({ amountDueNow: 0, orderSummary: {} });
  const listPage = async () => ({ has_more: false, data: account.txns });
  const work = async () => { await fees.sync({ listPage }); return share.applyShopFees({ bookingIds: made }); };

  const template = await booking.findOne({
    where: { paymentType: 'card', laundryShopId: 16 },
    // A card customer, so every payment of the order can be found at Stripe.
    include: [{ model: models.users, as: 'customer', required: true, attributes: [], where: { stripeCustomerId: { [models.Sequelize.Op.ne]: null } } }],
    order: [['id', 'DESC']],
  });
  assert.ok(template, 'needs a local card order of shop 16');
  const owner = await walletService.resolveShopOwnerUserId(16);
  const position = async () => { const s = await walletService.getWalletSummary(owner); return r2(s.platformOwesAgent - s.cashDueToPlatform); };

  /** Laundry 35 (shop 80% = 28, admin 7) + service fee 5 = 40; 25 at booking, 15 later. */
  const order = async (name, over = {}, bill = {}) => {
    const raw = template.get({ plain: true });
    delete raw.id;
    delete raw.customer;
    const b = await booking.create({
      ...raw, orderTrackId: `${TAG}-${name}`, bookingStatusId: 17, paymentType: 'card', paymentConfirmed: true,
      paymentIntentId: null, pickupPaymentIntentId: null, balancePaymentMethod: 'card', balanceCollectedVia: null,
      collectionDate: DAY, orderAmount: 40, minimumOrderAmount: 0, revenueRampStep: null, deletedAt: null, ...over,
    }, { hooks: false });
    made.push(b.id);
    await billingDetails.create({ bookingId: b.id, categoryCharge: 35, serviceCharge: 5, upfrontAmount: 20, discount: 0, total: 40, zoneAdminCommission: 7, agentEarning: 28, paymentStatus: 'Paid', ...bill });
    return b;
  };
  const payTwice = async (b) => {
    const first = charge(b, 25, 'booking_auth_hold');
    await b.update({ paymentIntentId: first, pickupPaymentIntentId: first }, { hooks: false });
    charge(b, 15, 'delivery_balance');
  };

  /** The bill of the order screens, from the recorded rows. */
  const customerBill = async (id) => {
    const { buildPaymentSummaryForBooking, enrichPaymentSummary } = require('../utils/invoicePaymentSummary');
    const ps = enrichPaymentSummary(
      buildPaymentSummaryForBooking('card', { laundrySubtotal: 0, serviceFee: 5, minimumOrderPayment: 20, driverTip: 0, currency: 'GBP', currencySymbol: '£' }),
      { paymentType: 'card', billingPaymentStatus: 'Pending' }
    );
    await require('../services/outstandingFeeService').applyToPaymentSummary(ps, id);
    await require('../utils/invoiceBill').attachInvoiceBill(ps, id);
    return ps.bill;
  };

  const table = [];
  /** shop = its wallet rows for the order; admin = what is left at Stripe (and in the till). */
  const check = async (name, b, before, want) => {
    const rows = await wallet.findAll({ where: { bookingId: b.id, userId: owner }, raw: true });
    const shop = r2(rows.filter((w) => !/cash_/.test(w.referenceType)).reduce((t, w) => t + (w.type === 'credit' ? 1 : -1) * Number(w.amount), 0));
    const cash = r2(rows.reduce((t, w) => t + (w.referenceType === 'cash_collected' ? Number(w.amount) : w.referenceType === 'cash_refunded' ? -Number(w.amount) : 0), 0));
    const txns = await stripeFee.findAll({ where: { bookingId: b.id }, raw: true });
    const charged = r2(txns.reduce((t, x) => t + Math.max(0, Number(x.amount)), 0));
    const refunded = r2(txns.reduce((t, x) => t - Math.min(0, Number(x.amount)), 0));
    const fee = r2(txns.reduce((t, x) => t + Number(x.fee), 0));
    const admin = r2(charged - refunded - fee + cash - shop);
    const split = await fees.forBooking(b.id);
    table.push({ case: name, 'customer paid': r2(charged + cash), refunded, 'stripe fee': fee, 'fee by shop': split.shopPaid, 'fee by admin': split.platformPaid, shop, admin });
    assert.deepEqual({ refunded, shop, admin, shopFee: split.shopPaid }, want, name);
    assert.equal(r2((await position()) - before), r2(shop - cash), `${name}: what the platform owes the shop moved by exactly this order`);
    assert.equal(r2(split.shopPaid + split.platformPaid), fee, `${name}: the fee is paid once`);
  };

  try {
    await runtimeSettings.updateSettings({ stripeFeeShopPays: true });
    // A first import exists on every running system; payments after it can be charged to shops.
    assert.ok(await stripeFee.min('createdAt'), 'run the backend once so Stripe fees were imported');

    // 1. Card at booking + card balance: two payments, two fees (0.58 + 0.43).
    let before = await position();
    const a = await order('card', { bookingStatusId: 11 }, { paymentStatus: 'Pending' });
    await payTwice(a);
    await work();
    assert.equal((await fees.forBooking(a.id)).shopPaid, 0, 'nothing is taken before the shop earned');
    assert.equal((await fees.forBooking(a.id)).shopDue, 1.01);
    await a.update({ bookingStatusId: 17 }, { hooks: false });
    await billingDetails.update({ paymentStatus: 'Paid' }, { where: { bookingId: a.id } });
    assert.equal((await fees.forBooking(a.id)).shopPending, 0, 'nothing is waiting before the shop earned');
    assert.equal((await walletService.creditAgentForPaidBooking(a.id)).credited, true);
    const waiting = await fees.forBooking(a.id);
    assert.deepEqual([waiting.shopPaid, waiting.shopPending], [0, 1.01], 'earned, the fee is on its way');
    await Promise.all([work(), work()]);
    await work();
    assert.equal((await fees.forBooking(a.id)).shopPending, 0);
    await check('card + card balance', a, before, { refunded: 0, shop: 26.99, admin: 12, shopFee: 1.01 });
    const shown = (await share.forShopOrders([a.id])).get(a.id);
    assert.deepEqual(shown.rows.map((x) => [x.label, x.amount, x.fee]), [['Paid at booking', 25, 0.58], ['Balance payment', 15, 0.43]]);
    const debit = await wallet.findOne({ where: { bookingId: a.id, referenceType: 'stripe_fee' }, raw: true });
    assert.match(debit.description, /paid at booking 0\.58 \+ balance payment 0\.43/);

    // 2. Part of it refunded: the fee stays, the shop's share goes down with the refund.
    before = await position();
    const p = await order('partial');
    await payTwice(p);
    await walletService.creditAgentForPaidBooking(p.id);
    await work();
    await adminRefundService.issueRefund(p.id, { amount: 10, reason: 'test', idempotencyKey: `${TAG}p` }, 1);
    await work();
    await check('£10 refunded of £40', p, before, { refunded: 10, shop: 19.99, admin: 9, shopFee: 1.01 });

    // 3. Everything refunded: the shop earned nothing, so its fee comes back.
    before = await position();
    const f = await order('full');
    await payTwice(f);
    await walletService.creditAgentForPaidBooking(f.id);
    await work();
    await adminRefundService.issueRefund(f.id, { amount: 40, mode: 'full', reason: 'test', idempotencyKey: `${TAG}f` }, 1);
    await work();
    await check('all refunded', f, before, { refunded: 40, shop: 0, admin: -1.01, shopFee: 0 });
    assert.equal(Number((await wallet.findOne({ where: { bookingId: f.id, referenceType: 'stripe_fee_returned' }, raw: true })).amount), 1.01);

    // 4/5. Customer cancels after the upfront was taken: free, then with a £10 fee.
    for (const [name, fee, want] of [
      ['customer cancel, free', 0, { refunded: 25, shop: 0, admin: -0.58, shopFee: 0 }],
      ['customer cancel, £10 fee', 10, { refunded: 15, shop: 9.42, admin: 0, shopFee: 0.58 }],
    ]) {
      before = await position();
      const c = await order(`cancel${fee}`, { bookingStatusId: 5 }, { total: 0, agentEarning: 0, zoneAdminCommission: 0, categoryCharge: 0, paymentStatus: 'Pending' });
      const pi = charge(c, 25, 'booking_auth_hold');
      await c.update({ paymentIntentId: pi }, { hooks: false });
      cancelService.calculateCancellationCharge = async (_b, _p, _c, prepaid) => ({ cancellationCharge: fee, refundAmount: prepaid - fee, currency: 'GBP', policyApplied: null, reason: 'test', message: 'ok' });
      await cancelService.cancelCustomerBooking(c.id, c.customerId, null, 'test');
      await work();
      await check(name, c, before, want);
      // The order screens show the same money.
      const shownBill = await customerBill(c.id);
      assert.deepEqual(shownBill.cancelled, { fees: fee, paidAtBooking: 25, paidOnItsOwn: 0, refundedToCard: 25 - fee, creditReturned: 0 }, `${name}: bill`);
      assert.equal(await require('../services/support/supportOrderDetails').refundedTotal(c.id), 25 - fee, `${name}: refund on tickets and tracking`);
    }

    // 5b. Cancel after a missed collection, with the real fee rules: a forgiven no-show costs £10
    // to cancel, a charged one is not charged again. Either way the customer pays £10 in all.
    delete cancelService.calculateCancellationCharge;
    cancelService.resolveCancellationPolicy = async () => ({ cancellationConfig: {
      prePickupFreeChargeWindowMinutes: 120, prePickupFirstCancellationLeniency: true, prePickupAbsoluteAmount: 0, allowCancelUnprocessed: true,
      unprocessedAbsoluteAmount: 10, customerLeniencyEnabled: true, courtesyWindowDays: 30, courtesyCount: 1, courtesyCapAmount: 0,
      prePickupAbsoluteCurrency: 'GBP', unprocessedAbsoluteCurrency: 'GBP',
    } });
    for (const [name, noShowFee, want] of [
      ['free no-show, then cancel', 0, { refunded: 15, shop: 9.42, admin: 0, shopFee: 0.58 }],
      ['£10 no-show, then cancel', 10, { refunded: 25, shop: 9.07, admin: 0, shopFee: 0.93 }],
    ]) {
      before = await position();
      const c = await order(`missed${noShowFee}`, { bookingStatusId: 3, pickupAttemptCount: 1, pickupRescheduleRequired: true }, { total: 0, agentEarning: 0, zoneAdminCommission: 0, categoryCharge: 0, paymentStatus: 'Pending' });
      const pi = charge(c, 25, 'booking_auth_hold');
      await c.update({ paymentIntentId: pi }, { hooks: false });
      const miss = await models.bookingAttempt.create({
        bookingId: c.id, attemptType: 'pickup', attemptNumber: 1, status: 'failed', arrivedAt: new Date(), failedAt: new Date(),
        feeAmount: noShowFee, feeCurrency: 'GBP', feeWaived: !noShowFee, feeWaiveReason: noShowFee ? null : 'Auto-forgive (1/1)', failureChargesFee: true,
      });
      if (noShowFee) {
        await require('../services/outstandingFeeService').recordChargedFee({
          feeType: 'no_show', sourceRefId: miss.id, bookingId: c.id, amount: noShowFee, currency: 'GBP', paymentIntentId: charge(c, noShowFee, 'no_show_fee'),
        });
      }
      const result = await cancelService.cancelCustomerBooking(c.id, c.customerId, null, 'test');
      assert.equal(result.cancellationCharge, 10 - noShowFee, name);
      await work();
      await check(name, c, before, want);
    }

    // 6. Admin cancels a paid order.
    before = await position();
    const ac = await order('admincancel');
    await payTwice(ac);
    await walletService.creditAgentForPaidBooking(ac.id);
    await work();
    await cancelService.cancelBookingByAdmin(ac.id, { adminUserId: 1, reasonText: 'test' });
    await work();
    await check('admin cancel', ac, before, { refunded: 40, shop: 0, admin: -1.01, shopFee: 0 });

    // 7. Third missed pickup: £10 no-show fee kept from the upfront, the rest refunded.
    before = await position();
    const n = await order('noshow', { bookingStatusId: 19 }, { total: 0, agentEarning: 0, zoneAdminCommission: 0, categoryCharge: 0, paymentStatus: 'Pending' });
    const npi = charge(n, 25, 'booking_auth_hold');
    await n.update({ paymentIntentId: npi }, { hooks: false });
    const attempt = await models.bookingAttempt.create({ bookingId: n.id, attemptType: 'pickup', attemptNumber: 3, status: 'failed', arrivedAt: new Date(), failedAt: new Date(), feeAmount: 10, feeCurrency: 'GBP', feeWaived: false });
    await noShow.settlePickupAttemptsExhausted({ bookingId: n.id, attemptId: attempt.id });
    await work();
    await check('3 missed pickups, £10 fee', n, before, { refunded: 15, shop: 9.42, admin: 0, shopFee: 0.58 });
    assert.deepEqual((await customerBill(n.id)).cancelled, { fees: 10, paidAtBooking: 25, paidOnItsOwn: 0, refundedToCard: 15, creditReturned: 0 });

    // 8. Cash order: Stripe is not used, no fee.
    before = await position();
    const cash = await order('cash', { paymentType: 'cash', balanceCollectedVia: 'cash', balancePaymentMethod: 'cash' });
    await walletService.creditAgentForPaidBooking(cash.id, { cashCollectedAmount: 40 });
    await work();
    await check('cash', cash, before, { refunded: 0, shop: 28, admin: 12, shopFee: 0 });

    // 9. New shop's first order (laundry 100% to admin): the shop earned nothing, pays nothing.
    before = await position();
    const ramp = await order('ramp', { revenueRampStep: 1 }, { agentEarning: 0, zoneAdminCommission: 35 });
    await payTwice(ramp);
    await work();
    await check('ramp order 1', ramp, before, { refunded: 0, shop: 0, admin: 38.99, shopFee: 0 });

    // 11-17. Who pays when the order changes shop, a customer fee is refunded, or it is the shop's fault.
    const ofs = require('../services/outstandingFeeService');
    const other = await models.addressDb.findOne({ where: { addressType: 'LaundaryShopAddress', userId: { [models.Sequelize.Op.notIn]: [owner], [models.Sequelize.Op.ne]: null } } });
    assert.ok(other, 'needs a second local shop');
    const NOTHING = { total: 0, agentEarning: 0, zoneAdminCommission: 0, categoryCharge: 0, paymentStatus: 'Pending' };
    const inWallet = async (b, userId) => {
      const rows = await wallet.findAll({ where: { bookingId: b.id, userId }, raw: true });
      const sum = (type) => r2(rows.filter((w) => w.referenceType === type).reduce((t, w) => t + Number(w.amount), 0));
      return {
        fee: r2(sum('stripe_fee') - sum('stripe_fee_returned')),
        net: r2(rows.reduce((t, w) => t + (w.type === 'credit' ? 1 : -1) * Number(w.amount), 0)),
      };
    };
    let ref = Number(String(Date.now()).slice(-8)) * 10;
    const customerFee = (b, amount, feeType, chargeType) => ofs.recordChargedFee({
      feeType, sourceRefId: (ref += 1), bookingId: b.id, amount, currency: 'GBP', paymentIntentId: charge(b, amount, chargeType),
    });
    const upfront = async (b) => {
      const pi = charge(b, 25, 'booking_auth_hold');
      await b.update({ paymentIntentId: pi, pickupPaymentIntentId: pi }, { hooks: false });
    };

    // 11. Moved while the driver was out (£5), then given to another shop, which finishes it.
    const mv = await order('moved', { bookingStatusId: 3 }, NOTHING);
    await upfront(mv);
    await customerFee(mv, 5, 'reschedule', 'reschedule_fee');
    await work();
    // It earned the £5 only: it pays both fees so far (0.28 + 0.58) out of it.
    assert.deepEqual(await inWallet(mv, owner), { fee: 0.86, net: 4.14 });
    await mv.update({ laundryShopId: other.id, bookingStatusId: 17 }, { hooks: false });
    await billingDetails.update({ total: 40, agentEarning: 28, zoneAdminCommission: 7, categoryCharge: 35, paymentStatus: 'Paid' }, { where: { bookingId: mv.id } });
    charge(mv, 15, 'delivery_balance');
    await walletService.creditAgentForPaidBooking(mv.id);
    await Promise.all([work(), work()]);
    await work();
    assert.deepEqual(await inWallet(mv, owner), { fee: 0.28, net: 4.72 }, 'the first shop pays only for the £5 it got');
    assert.deepEqual(await inWallet(mv, other.userId), { fee: 1.01, net: 26.99 }, 'the shop that finished pays booking + balance');
    const mvFees = await fees.forBooking(mv.id);
    assert.deepEqual([mvFees.total, mvFees.shopPaid, mvFees.platformPaid, mvFees.shopPending], [1.29, 1.29, 0, 0], 'paid once');
    assert.deepEqual(mvFees.shops.map((x) => x.paid), [1.01, 0.28]);
    assert.ok(mvFees.shops[1].name, 'the first shop by its name');
    const mvShown = (await share.forShopOrders([mv.id])).get(mv.id);
    assert.deepEqual([mvShown.rows.map((x) => x.label), mvShown.due, mvShown.paid], [['Paid at booking', 'Balance payment'], 1.01, 1.01]);

    // 12. Delivered, a £10 no-show fee on the way; everything refunded: the £10 leaves the shop too.
    before = await position();
    const feesBefore = (await walletService.getWalletSummary(owner)).customerFeesOwedToShop;
    const nf = await order('feeback');
    await payTwice(nf);
    await customerFee(nf, 10, 'no_show', 'no_show_fee');
    await walletService.creditAgentForPaidBooking(nf.id);
    await work();
    assert.equal((await inWallet(nf, owner)).net, 36.64);
    assert.equal((await share.forShopOrders([nf.id])).get(nf.id).customerFees, 10, 'the shop app shows the £10');
    const nfRefund = await adminRefundService.issueRefund(nf.id, { mode: 'full', reason: 'test', idempotencyKey: `${TAG}nf` }, 1);
    assert.equal(nfRefund.policyFeeClawback, 10);
    assert.equal(await ofs.clawbackRefundedFees(nf.id, { charges: (await adminRefundService.buildRefundPreview(nf.id)).charges, nothingLeft: true }), 0, 'never taken twice');
    await work();
    assert.equal((await ofs.forBooking(nf.id)).totals.shopShareGivenBack, 10);
    assert.equal((await share.forShopOrders([nf.id])).get(nf.id).customerFees, 0);
    assert.match((await ofs.forBooking(nf.id)).fromThisOrder[0].moneyFlow, /given back with a refund/);
    assert.equal(r2((await walletService.getWalletSummary(owner)).customerFeesOwedToShop), feesBefore, 'the wallet no longer shows the £10 as owed');
    await check('no-show fee, all refunded', nf, before, { refunded: 50, shop: 0, admin: -1.36, shopFee: 0 });

    // 13. Only the order's own money goes back (£40 of £50): the shop keeps the fee, and pays Stripe from it.
    before = await position();
    const kept = await order('feekept');
    await payTwice(kept);
    await customerFee(kept, 10, 'no_show', 'no_show_fee');
    await walletService.creditAgentForPaidBooking(kept.id);
    await work();
    const keptRefund = await adminRefundService.issueRefund(kept.id, { amount: 40, mode: 'partial', reason: 'test', idempotencyKey: `${TAG}kp` }, 1);
    assert.equal(keptRefund.policyFeeClawback, 0);
    await work();
    await check('order money back, no-show fee kept', kept, before, { refunded: 40, shop: 8.64, admin: 0, shopFee: 1.36 });
    table.pop(); // its fee is not an order's laundry money: outside the totals below

    // 14. The £10 kept from the upfront of a cancelled order is given back later.
    before = await position();
    const cb = await order('cancelback', { bookingStatusId: 5 }, NOTHING);
    await upfront(cb);
    cancelService.calculateCancellationCharge = async (_b, _p, _c, prepaid) => ({ cancellationCharge: 10, refundAmount: prepaid - 10, currency: 'GBP', policyApplied: null, reason: 'test', message: 'ok' });
    await cancelService.cancelCustomerBooking(cb.id, cb.customerId, null, 'test');
    delete cancelService.calculateCancellationCharge;
    await work();
    assert.equal((await inWallet(cb, owner)).net, 9.42);
    await adminRefundService.issueRefund(cb.id, { mode: 'full', reason: 'goodwill', idempotencyKey: `${TAG}cb` }, 1);
    await work();
    await check('cancel fee given back later', cb, before, { refunded: 25, shop: 0, admin: -0.58, shopFee: 0 });
    assert.deepEqual((await customerBill(cb.id)).cancelled, { fees: 0, paidAtBooking: 25, paidOnItsOwn: 0, refundedToCard: 25, creditReturned: 0 });

    // 15/16. Full refund of a paid order, by fault.
    for (const [faultBy, want] of [
      ['shop', { refunded: 40, shop: -1.01, admin: 0, shopFee: 1.01 }],
      ['platform', { refunded: 40, shop: 0, admin: -1.01, shopFee: 0 }],
    ]) {
      before = await position();
      const fb = await order(`fault${faultBy}`);
      await payTwice(fb);
      await walletService.creditAgentForPaidBooking(fb.id);
      await work();
      await adminRefundService.issueRefund(fb.id, { mode: 'full', reason: 'test', faultBy, idempotencyKey: `${TAG}${faultBy}` }, 1);
      await work();
      await work();
      await check(`all refunded, fault: ${faultBy}`, fb, before, want);
      assert.equal((await fees.forBooking(fb.id)).shopFault, faultBy === 'shop');
    }
    await assert.rejects(adminRefundService.issueRefund(a.id, { amount: 1, reason: 'test', faultBy: 'nobody' }, 1), /faultBy/);

    // 17. Admin cancels after the upfront was taken because the shop failed.
    before = await position();
    const sc = await order('shopcancel', { bookingStatusId: 5 }, NOTHING);
    await upfront(sc);
    await cancelService.cancelBookingByAdmin(sc.id, { adminUserId: 1, reasonText: 'shop never came', faultBy: 'shop' });
    await work();
    await check("admin cancel, shop's fault", sc, before, { refunded: 25, shop: -0.58, admin: 0, shopFee: 0.58 });
    const scEntry = await wallet.findOne({ where: { bookingId: sc.id, referenceType: 'stripe_fee' }, raw: true });
    assert.match(scEntry.description, /because of the shop \(paid at booking 0\.58\)/);

    // Not orders of one shop with plain laundry money: outside the totals compared below.
    for (const gone of [mv, kept]) {
      const pis = account.txns.filter((t) => t.source.metadata.bookingId === String(gone.id)).map((t) => t.source.payment_intent);
      for (const m of ['stripeFee', 'wallet', 'bookingRefund', 'billingDetails']) await models[m].destroy({ where: { bookingId: gone.id }, force: true });
      account.txns = account.txns.filter((t) => !pis.includes(t.source.payment_intent));
      await gone.update({ laundryShopId: 16 }, { hooks: false });
    }

    // 10. Setting off: the platform pays. Turning it off never rewrites what was charged.
    await runtimeSettings.updateSettings({ stripeFeeShopPays: false });
    before = await position();
    const off = await order('off');
    await payTwice(off);
    await walletService.creditAgentForPaidBooking(off.id);
    await work();
    await check('setting off', off, before, { refunded: 0, shop: 28, admin: 10.99, shopFee: 0 });
    assert.equal((await fees.forBooking(a.id)).shopPaid, 1.01);

    // Before the order is delivered and paid, admin can give back everything or nothing.
    const early = await order('early', { bookingStatusId: 11 }, { paymentStatus: 'Pending' });
    const earlyPi = charge(early, 25, 'booking_auth_hold');
    await early.update({ paymentIntentId: earlyPi, pickupPaymentIntentId: earlyPi }, { hooks: false });
    assert.match((await adminRefundService.buildRefundPreview(early.id)).partialBlockedReason, /delivered and paid/);
    await assert.rejects(
      adminRefundService.issueRefund(early.id, { amount: 5, reason: 'test', idempotencyKey: `${TAG}e1` }, 1),
      /delivered and paid/
    );
    // The automatic refund after a piece came off the bill still goes, and the shop is still paid.
    await adminRefundService.issueRefund(early.id, { amount: 5, reason: 'test', idempotencyKey: `onhold-removal-${TAG}`, repriced: true }, null);
    await early.update({ bookingStatusId: 17 }, { hooks: false });
    await billingDetails.update({ paymentStatus: 'Paid', agentEarning: 12 }, { where: { bookingId: early.id } });
    const paidNow = await walletService.creditAgentForPaidBooking(early.id);
    assert.equal(paidNow.credited, true, 'an automatic overpayment refund does not cost the shop its earning');
    assert.equal(await walletService.getNetCommissionForBooking(early.id), 12);
    // Not part of the totals below.
    for (const m of ['stripeFee', 'wallet', 'bookingRefund', 'billingDetails']) {
      await models[m].destroy({ where: { bookingId: early.id }, force: true });
    }
    account.txns = account.txns.filter((t) => t.source.payment_intent !== earlyPi);

    // A partly refunded order: every page shows what the wallet really holds.
    const { loadOrders, loadPeriodTotals } = require('../services/Admin/shopRevenueService');
    const line10 = (await loadOrders(16, null, 1, 5, p.orderTrackId)).rows[0];
    assert.deepEqual([line10.gross, line10.shopNet, line10.platformTake], [30, 21, 9]);
    assert.deepEqual(await adminRefundService.refundsTakenFrom(p.id), { shop: 7, platform: 3 });
    const day = { start: new Date(`${DAY}T00:00:00Z`), end: new Date(`${DAY}T23:59:59Z`) };
    const totals = await loadPeriodTotals(16, day);
    assert.equal(r2(totals.shopNet + totals.platformTake), totals.grossRevenue, 'shop + admin = customers paid');

    // Admin earnings, the shop's report and the settlement screens say the same.
    const q = { period: 'custom', startDate: DAY, endDate: DAY };
    const all = await earnings.listByShop(q);
    const sum = (k) => r2(table.reduce((t, x) => t + x[k], 0));
    assert.equal(all.totals.stripeFeesShop, sum('fee by shop'));
    assert.equal(all.totals.stripeFees, sum('fee by admin'));
    // What customers' fees brought the shops is outside this page (not an order's laundry).
    assert.equal(all.totals.adminNet, sum('admin'), 'Admin keeps = what is really left');
    const orderRow = (await earnings.forShop((await models.bussinessInformation.findOne({ where: { shopAddressId: 16 } })).id, q)).orders.find((o) => o.id === a.id);
    assert.deepEqual([orderRow.stripeFee, orderRow.stripeFeeShop, orderRow.adminNet], [0, 1.01, 12]);
    const ledger = await walletService.listAdminSettlementLedger(owner, { limit: 200 });
    const summary = await walletService.getWalletSummary(owner);
    assert.equal(ledger.statement.lifetimeSettlementBalance, summary.balance, 'statement = summary');
    assert.equal(summary.rails.cashFromAgent.cardFees, summary.cardFeesCharged);
    const line = (await walletService.listAgentOrderBreakdown(owner, { limit: 100 })).orders.find((o) => o.bookingId === p.id);
    assert.equal(line.cardFeeAmount, 1.01);
    console.table(table);
    console.log('stripeFeeShopPays.db.test.js: all assertions passed');
  } catch (err) {
    console.table(table);
    throw err;
  } finally {
    await runtimeSettings.updateSettings({ stripeFeeShopPays: settingWas });
    const where = { bookingId: made };
    const owed = await models.customerOutstandingFee.findAll({ where: { sourceBookingId: made }, attributes: ['id'], raw: true });
    await models.customerOutstandingFeeEvent.destroy({ where: { feeId: owed.map((x) => x.id) } });
    await models.customerOutstandingFee.destroy({ where: { sourceBookingId: made } });
    for (const m of ['stripeFee', 'wallet', 'bookingRefund', 'cancelBooking', 'bookingAttempt', 'bookingHistory', 'missedPickupSettlement', 'billingDetails']) {
      await models[m].destroy({ where, force: true }).catch((e) => console.error('cleanup', m, e.message));
    }
    await booking.destroy({ where: { id: made }, force: true });
  }
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
