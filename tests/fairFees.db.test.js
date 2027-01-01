'use strict';

/**
 * Who pays when a visit goes wrong (local database): the one at fault, and once per trip.
 *  - nobody has set off: changing the time is free;
 *  - the driver is out: changing the time ends the trip and costs the fee, every time;
 *  - the driver is late, or the visit failed because of us: free, and it does not count toward
 *    the automatic cancellation, the free no-show or the storage fee;
 *  - cancelling after a wasted trip costs the set-off fee less what was taken for it.
 * Makes its own customer, driver and orders and removes them. No push, e-mail or charge leaves it.
 */
require('dotenv').config();
const assert = require('assert');
const path = require('path');
const pushes = [];
const events = [];
const charges = [];
let cardWorks = true;
const notification = require('../utils/notification');
notification.sendNotification = async (id, title, body, data) => { pushes.push({ id: Number(id), title, body, data }); return { sent: false }; };
const socketFile = require.resolve(path.join(__dirname, '..', 'socket_io'));
require.cache[socketFile] = { id: socketFile, filename: socketFile, loaded: true, exports: { sendEvent: async (id, e) => { events.push({ id: Number(id), ...e }); }, getIO: () => null } };
const stripe = require('../controllers/stripe');
stripe.chargeOffSession = async (amount) => { if (!cardWorks) throw new Error('declined'); charges.push(amount); return { id: `pi_test_${Date.now()}`, status: 'succeeded' }; };
const adminAlerts = require('../services/Admin/adminAlertService');
const alerts = [];
adminAlerts.sendAdminAlert = async (a) => { alerts.push(a); };

const moment = require('moment-timezone');
const models = require('../models');
const settings = require('../services/Admin/runtimeSettingsService');
const noShow = require('../services/Agent/noShowEnforcementService');
const reschedule = require('../services/Customer/rescheduleBookingService');
const cancel = require('../services/Customer/cancelBookingService');
const orders = require('../services/Customer/customerOrderService');
const storage = require('../services/storageFeeService');
const notify = require('../services/Agent/customerNotifyService');
const reasonsMigration = require('../migrations/20270101120000-fair-fee-fail-reasons');
const { booking, bookingAttempt, bookingAssignmentEvent, bookingReschedule, bookingHistory, billingDetails, customerSelectedService, users, addressDb } = models;
const { Op } = models.Sequelize;

(async () => {
  if (process.env.NODE_ENV === 'production') throw new Error('Local databases only');
  await reasonsMigration.up(models.sequelize.getQueryInterface());
  await reasonsMigration.up(models.sequelize.getQueryInterface()); // twice: adds nothing
  const mails = [];
  noShow._sendCustomerAttemptFailureEmail = async (m) => { mails.push(m); };
  require('../services/Agent/attemptFailInstructionService').validateFailComplianceAck = async () => ({ setId: null, version: null, snapshot: null });
  const realBool = settings.getBoolean;
  settings.getBoolean = async (k) => (k === 'geofenceBypassEnabled' || k === 'noShowBypassEnabled' ? true : realBool(k));
  const realInt = settings.getInteger;
  settings.getInteger = async (k) => (k === 'noShowBypassMinutes' ? 0 : realInt(k));
  let contacted = true;
  notify.getContactSummary = async () => ({ hasContactedCustomer: contacted, smsSent: false, callMade: contacted });

  const template = await booking.findOne({ where: { laundryShopId: { [Op.ne]: null } }, order: [['id', 'DESC']] });
  const shop = await addressDb.findByPk(template.laundryShopId, { attributes: ['id', 'userId'] });
  const OWNER = Number(shop.userId);
  const base = (await users.findByPk(template.customerId)).get({ plain: true });
  const stamp = Date.now();
  let customer = null;
  const people = [];
  const newCustomer = async () => {
    customer = await users.create({ firstName: 'Fair', lastName: 'Test', email: `fair-${stamp}-${people.length}@example.test`, userTypeId: base.userTypeId, status: true, stripeCustomerId: 'cus_test' });
    people.push(customer.id);
  };
  const driver = await users.create({ firstName: 'Ali', lastName: 'Driver', email: `fair-drv-${stamp}@example.test`, userTypeId: base.userTypeId, roleId: 6, employeeOff: OWNER, classifiedAsId: 1, status: true });
  const DRIVER = Number(driver.id);
  people.push(DRIVER);
  const quick = (await models.service.findAll({ where: { status: true }, raw: true }))
    .map((s) => ({ ...s, days: require('../utils/turnaroundTime').parseTimeRequiredDays(s.timeRequired) }))
    .sort((a, b) => a.days - b.days)[0];

  const tz = template.operationalTimeZone || 'Europe/London';
  const clock = (minutes) => moment.tz(tz).add(minutes, 'minutes');
  const day = (n) => moment.tz(tz).add(n, 'days').format('YYYY-MM-DD');
  /** A slot around now: [from, to] minutes from now, on the day it starts. */
  const slot = (leg, from, to) => ({ [`${leg}Date`]: clock(from).format('YYYY-MM-DD'), [`${leg}TimeFrom`]: clock(from).format('HH:mm:ss'), [`${leg}TimeTo`]: clock(to).format('HH:mm:ss') });
  const ON_TIME = [-30, 30];
  const OVER_10 = [-70, -10];
  const OVER_20 = [-80, -20];
  const rules = {
    cancellation: { id: null, cancellationConfig: { prePickupAbsoluteAmount: 0, allowCancelUnprocessed: true, unprocessedAbsoluteAmount: 10, prePickupAbsoluteCurrency: 'GBP', unprocessedAbsoluteCurrency: 'GBP' } },
    reschedule: { id: null, rescheduleConfig: { isActive: true, atPickupAbsoluteAmount: 3, atDeliveryAbsoluteAmount: 5, atDeliveryAbsoluteCurrency: 'GBP', atDeliveryCourtesyCountEnabled: true, atDeliveryCourtesyCount: 5, courtesyWindowDays: 30, customerLeniencyEnabled: true, courtesyCount: 5, courtesyCapAmount: 0 } },
    noShow: { id: null, noShowConfig: { enableForPickup: true, enableForDelivery: true, useUnifiedFee: true, feeType: 'absolute', pickupNoShowFee: 10, currency: 'GBP', graceMinutesOnSite: 0, waiveFeeIfDriverLate: true, driverLateSLA: 15, autoForgiveFirstNoShow: false } },
  };
  const ids = [];
  const make = async (over = {}, opts = {}) => {
    const { id: _i, orderTrackId: _t, createdAt: _c, updatedAt: _u, deletedAt: _d, ...rest } = template.get({ plain: true });
    const b = await booking.create({
      ...rest, customerId: customer.id, invoiceStatus: 'none', paymentConfirmed: false, paymentType: 'cash', paymentMethodId: null, paymentIntentId: null,
      pickupAttemptCount: 0, deliveryAttemptCount: 0, maxPickupAttempts: 3, pickupRescheduleRequired: false, pickupDriverLate: false, noShowFeeAccrued: 0,
      rescheduledCount: 0, rescheduleCharge: 0, noShowPolicyId: null, cancellationPolicyId: null, orderAmount: 40,
      policySnapshot: { ...rules, noShow: { ...rules.noShow, noShowConfig: { ...rules.noShow.noShowConfig, ...(opts.noShow || {}) } }, ...(opts.storage ? { storage: opts.storage } : {}) },
      driverId: DRIVER, deliveryDriverId: DRIVER, ...slot('collection', ...ON_TIME), deliveryDate: day(20), deliveryTimeFrom: '18:00:00', deliveryTimeTo: '19:00:00', ...over,
    });
    ids.push(b.id);
    await billingDetails.create({ bookingId: b.id, total: 40, upfrontAmount: 20, serviceCharge: 5 });
    await customerSelectedService.create({ bookingId: b.id, serviceId: quick.id, date: day(0), time: '09:00:00', status: true, items: 2 });
    return b.id;
  };
  const CARD = { paymentType: 'card', paymentMethodId: 'pm_test', paymentConfirmed: true };
  const atDoor = (bookingId, attemptType, minutesAgo = 5) => bookingAttempt.create({ bookingId, attemptType, attemptNumber: 1, status: 'arrived', arrivedAt: new Date(Date.now() - minutesAgo * 60000), feeAmount: 0, feeCurrency: 'GBP', driverId: DRIVER });
  const read = (id) => booking.findByPk(id, { raw: true });
  const move = async (id, over = {}) => reschedule.rescheduleCustomerBooking(id, customer.id, {
    collectionDate: day(3), collectionTimeFrom: '15:00', collectionTimeTo: '16:00', deliveryDate: day(25), deliveryTimeFrom: '18:00', deliveryTimeTo: '19:00', rescheduleType: 'full', ...over,
  }, 'test');
  const reasonId = async (code) => (await models.attemptFailReason.findOne({ where: { code } })).id;
  const fail = async (id, attemptType = 'pickup', code = 'customer_not_home') => noShow.markAttemptFailed({
    bookingId: id, attemptType, reasonId: await reasonId(code), reasonNote: 'test', driverLat: 51.5, driverLng: -0.1, actorUserId: DRIVER,
    wallClock: { date: clock(0).format('YYYY-MM-DD'), time: clock(0).format('HH:mm:ss') },
  });
  const page = async (id) => { const d = await orders.bookingDetailsById({ bookingId: id, userId: customer.id }); return d.data || d; };
  const cancelFee = async (id) => Number((await page(id)).cancellationSummary.feePreview.cancellationCharge);
  const owed = async (id, feeType) => (await models.customerOutstandingFee.findAll({ where: { bookingId: id, feeType }, raw: true }).catch(async () =>
    models.customerOutstandingFee.findAll({ where: { sourceBookingId: id, feeType }, raw: true }))).map((f) => Number(f.amount));
  const told = (id) => pushes.filter((p) => p.id === Number(id));
  const quietly = () => new Promise((r) => setTimeout(r, 60));

  const failures = [];
  const only = process.env.ONLY;
  const check = async (name, fn) => {
    if (only && !name.includes(only)) return;
    await newCustomer();
    for (const l of [pushes, events, charges, alerts, mails]) l.length = 0;
    cardWorks = true; contacted = true;
    try { await fn(); console.log(`ok   ${name}`); } catch (e) { failures.push(name); console.log(`FAIL ${name}: ${String(e.stack).slice(0, 700)}`); }
  };

  try {
    // ── Nobody has set off ────────────────────────────────────────────────
    for (const status of [2, 3]) {
      await check(`status ${status}: changing the time is free, again and again`, async () => {
        const id = await make({ bookingStatusId: status, collectionDate: day(1), collectionTimeFrom: '10:00:00', collectionTimeTo: '11:00:00' });
        for (const n of [3, 4, 5]) assert.strictEqual(Number((await move(id, { collectionDate: day(n) })).rescheduleCharge), 0);
        const row = await read(id);
        assert.deepStrictEqual([row.bookingStatusId, Number(row.rescheduleCharge), row.rescheduledCount, Number(row.driverId)], [status, 0, 3, DRIVER]);
        assert.strictEqual(await cancelFee(id), 0);
      });
    }
    for (const status of [6, 10, 11, 12]) {
      await check(`status ${status}: a new delivery time is free`, async () => {
        const id = await make({ bookingStatusId: status });
        assert.strictEqual(Number((await move(id)).rescheduleCharge), 0);
        assert.strictEqual((await read(id)).bookingStatusId, status);
      });
    }

    // ── The driver is on the way ──────────────────────────────────────────
    await check('on the way to collect: the fee, the trip ends, everybody hears it', async () => {
      const id = await make({ bookingStatusId: 4, ...CARD });
      const before = await page(id);
      assert.deepStrictEqual(before.rescheduleSummary.driverOut, { leg: 'pickup', atDoor: false });
      assert.strictEqual(before.rescheduleSummary.deliveryOnly, true, 'older apps only move the delivery');
      assert.strictEqual(before.rescheduleSummary.feePreview.rescheduleCharge, 0);
      assert.strictEqual(before.rescheduleSummary.moveCollection.feePreview.rescheduleCharge, 5);
      assert.strictEqual(await cancelFee(id), 10);
      await assert.rejects(move(id), (e) => e.errorCode === 'RESCHEDULE_FEE_CHANGED' && /update the app/.test(e.message) && /£5\.00/.test(e.message));
      await assert.rejects(move(id, { expectedFee: 0 }), /now on the way, so changing the time costs £5\.00/);
      assert.strictEqual((await read(id)).bookingStatusId, 4, 'nothing changed');
      const out = await move(id, { expectedFee: 5 });
      await quietly();
      assert.strictEqual(Number(out.rescheduleCharge), 5);
      assert.deepStrictEqual(charges, [5]);
      const row = await read(id);
      assert.deepStrictEqual([row.bookingStatusId, Number(row.driverId), Number(row.rescheduleCharge)], [3, OWNER, 5]);
      assert.strictEqual(String(row.collectionTimeFrom).slice(0, 5), '15:00');
      const audit = await bookingAssignmentEvent.findOne({ where: { bookingId: id }, raw: true });
      assert.deepStrictEqual([audit.source, Number(audit.toUserId)], ['customer_moved', OWNER]);
      assert.strictEqual((await bookingReschedule.findOne({ where: { bookingId: id }, raw: true })).phase, 'pickup_trip');
      assert.deepStrictEqual(told(DRIVER).map((p) => p.title), ['Stop: collection time changed']);
      assert.match(told(DRIVER)[0].body, /Do not go there now\. New time: .*15:00–16:00/);
      assert.ok(events.some((e) => e.id === DRIVER && e.type === 'orderReassignedFromYou'));
      assert.deepStrictEqual(told(OWNER).map((p) => p.title), ['New collection time — assign a driver']);
      assert.match(told(customer.id)[0].body, /£5\.00 was charged to your card/);
      // Cancelling now: the rest of the £10.
      assert.strictEqual(await cancelFee(id), 5);
      assert.match((await page(id)).cancellationSummary.feePreview.reason, /rest of the cancellation fee/);
      // The driver sets off again: the fee again, and the full fee to cancel.
      await booking.update({ bookingStatusId: 4, driverId: DRIVER, ...slot('collection', ...ON_TIME) }, { where: { id } });
      assert.strictEqual(await cancelFee(id), 10);
      assert.strictEqual(Number((await move(id, { expectedFee: 5, collectionDate: day(5) })).rescheduleCharge), 5);
      assert.strictEqual(Number((await read(id)).rescheduleCharge), 10);
      assert.strictEqual(await cancelFee(id), 0, 'two paid trips cover it');
    });
    await check('on the way to collect, only the delivery changes: free, the driver goes on', async () => {
      for (const over of [{ rescheduleType: 'delivery' }, { rescheduleType: 'full', same: true }]) {
        const id = await make({ bookingStatusId: 4 });
        const row = await read(id);
        const same = over.same ? { collectionDate: clock(ON_TIME[0]).format('YYYY-MM-DD'), collectionTimeFrom: String(row.collectionTimeFrom).slice(0, 5), collectionTimeTo: String(row.collectionTimeTo).slice(0, 8) } : {};
        assert.strictEqual(Number((await move(id, { rescheduleType: over.rescheduleType, ...same })).rescheduleCharge), 0);
        const after = await read(id);
        assert.deepStrictEqual([after.bookingStatusId, Number(after.driverId), after.collectionTimeFrom], [4, DRIVER, row.collectionTimeFrom]);
      }
    });
    await check('the card is declined: the time is saved and the fee is owed', async () => {
      cardWorks = false;
      const id = await make({ bookingStatusId: 4, ...CARD });
      const out = await move(id, { expectedFee: 5 });
      await quietly();
      assert.strictEqual(out.rescheduleFeeCharged, false);
      assert.match(told(customer.id)[0].body, /£5\.00 will be added to your next payment/);
      const rows = await models.customerOutstandingFee.findAll({ where: { customerId: customer.id }, raw: true });
      assert.deepStrictEqual(rows.map((r) => [r.feeType, Number(r.amount), r.status]), [['reschedule', 5, 'open']]);
    });
    await check('at the door to collect: the no-show fee, and the visit is closed', async () => {
      const id = await make({ bookingStatusId: 5, ...CARD });
      await atDoor(id, 'pickup');
      assert.strictEqual((await page(id)).rescheduleSummary.moveCollection.feePreview.rescheduleCharge, 10);
      await assert.rejects(move(id, { expectedFee: 5 }), /at your door, so changing the time costs £10\.00/);
      await move(id, { expectedFee: 10 });
      assert.strictEqual((await bookingAttempt.findOne({ where: { bookingId: id }, raw: true })).status, 'superseded');
      assert.strictEqual(await cancelFee(id), 0, 'the trip is paid');
      assert.strictEqual(await noShow.getOpenAttempt(id, 'pickup'), null);
    });
    await check('no no-show fee in the zone: the door costs the reschedule fee', async () => {
      const id = await make({ bookingStatusId: 5 }, { noShow: { enableForPickup: false } });
      await atDoor(id, 'pickup');
      assert.strictEqual((await page(id)).rescheduleSummary.moveCollection.feePreview.rescheduleCharge, 5);
    });
    for (const [status, fee] of [[13, 5], [14, 10]]) {
      await check(`status ${status}: a new delivery time costs £${fee} and the items go back`, async () => {
        const id = await make({ bookingStatusId: status, invoiceStatus: 'finalized', ...slot('delivery', ...ON_TIME) });
        if (status === 14) await atDoor(id, 'delivery');
        const s = (await page(id)).rescheduleSummary;
        assert.deepStrictEqual([s.canReschedule, s.deliveryOnly, s.moveCollection, s.feePreview.rescheduleCharge], [true, true, null, fee]);
        await move(id, { expectedFee: fee, rescheduleType: 'delivery' });
        await quietly();
        const row = await read(id);
        assert.deepStrictEqual([row.bookingStatusId, Number(row.deliveryDriverId), Number(row.driverId)], [12, OWNER, DRIVER]);
        assert.match(told(DRIVER)[0].body, /Take the items back to the shop/);
      });
    }
    await check('the order moved on meanwhile: nothing is charged or changed', async () => {
      const id = await make({ bookingStatusId: 4, ...CARD });
      const real = reschedule._assertFeeWasShown;
      reschedule._assertFeeWasShown = async () => { await booking.update({ bookingStatusId: 7 }, { where: { id } }); };
      try { await assert.rejects(move(id, { expectedFee: 5 }), /just moved on/); } finally { reschedule._assertFeeWasShown = real; }
      assert.deepStrictEqual([charges.length, (await read(id)).bookingStatusId, (await read(id)).rescheduledCount], [0, 7, 0]);
    });

    // ── The driver is late or never came ──────────────────────────────────
    for (const status of [3, 4]) {
      await check(`status ${status}: 20 minutes after the slot everything is free`, async () => {
        const id = await make({ bookingStatusId: status, ...slot('collection', ...OVER_20) });
        assert.strictEqual(await cancelFee(id), 0);
        assert.strictEqual(Number((await move(id)).rescheduleCharge), 0);
        assert.strictEqual(await cancelFee(id), 0, 'and it stays free');
      });
    }
    await check('10 minutes after the slot is still on time', async () => {
      const id = await make({ bookingStatusId: 4, ...slot('collection', ...OVER_10) });
      assert.strictEqual(await cancelFee(id), 10);
      assert.strictEqual((await page(id)).rescheduleSummary.moveCollection.feePreview.rescheduleCharge, 5);
    });
    await check('a driver who arrived in time and waited is not late', async () => {
      const id = await make({ bookingStatusId: 5, ...slot('collection', ...OVER_20) });
      await atDoor(id, 'pickup', 25);
      assert.strictEqual(await cancelFee(id), 10);
    });
    await check('late for the delivery: a new time is free', async () => {
      const id = await make({ bookingStatusId: 13, ...slot('delivery', ...OVER_20) });
      assert.strictEqual(Number((await move(id, { rescheduleType: 'delivery' })).rescheduleCharge), 0);
      assert.match(told(customer.id)[0].body, /our driver was late: there is no charge/);
    });

    // ── A failed visit ────────────────────────────────────────────────────
    await check('missed collection, fee taken: then a new time and cancelling are free', async () => {
      const id = await make({ bookingStatusId: 5 });
      await atDoor(id, 'pickup');
      assert.strictEqual(Number((await fail(id)).fee.feeAmount), 10);
      assert.deepStrictEqual(told(customer.id).map((p) => p.title), ['We missed you at collection']);
      assert.match(told(customer.id)[0].body, /fee of £10\.00 will be added to your next payment\. Please choose a new collection time in the app\. It is free\.$/);
      assert.strictEqual(mails[0].words.body, told(customer.id)[0].body);
      assert.strictEqual(await cancelFee(id), 0);
      assert.strictEqual(Number((await move(id)).rescheduleCharge), 0);
      assert.strictEqual(await cancelFee(id), 0);
    });
    await check('forgiven no-show: a new time is free, cancelling costs £10', async () => {
      const id = await make({ bookingStatusId: 5 }, { noShow: { autoForgiveFirstNoShow: true, autoForgiveCount: 1, autoForgivePeriod: 90 } });
      await atDoor(id, 'pickup');
      assert.strictEqual(Number((await fail(id)).fee.feeAmount), 0);
      assert.match(told(customer.id)[0].body, /no charge this time.*It is free\. If you cancel the order instead, a cancellation fee applies\.$/);
      assert.strictEqual(await cancelFee(id), 10);
      assert.strictEqual(Number((await move(id)).rescheduleCharge), 0);
      assert.strictEqual(await cancelFee(id), 10);
    });
    await check('our fault: free, not counted, and the third one tells the office', async () => {
      const id = await make({ bookingStatusId: 5 });
      for (const [n, code] of ['driver_emergency', 'shop_operational', 'customer_not_home'].entries()) {
        // The third time the driver comes 20 minutes after the slot.
        await booking.update({ bookingStatusId: 5, driverId: DRIVER, pickupRescheduleRequired: false, ...slot('collection', ...(n === 2 ? OVER_20 : ON_TIME)) }, { where: { id } });
        await noShow.openAttempt({ bookingId: id, attemptType: 'pickup', driverId: DRIVER });
        pushes.length = 0;
        const out = await fail(id, 'pickup', code);
        assert.deepStrictEqual([out.outcome, Number(out.fee.feeAmount), out.pickupAttemptCount], ['reschedule_required', 0, 0], code);
        assert.strictEqual(told(customer.id)[0].title, 'Sorry, we could not collect');
      }
      assert.match(told(customer.id)[0].body, /^Our driver did not come at the time you booked\. There is no charge/);
      assert.strictEqual(await cancelFee(id), 0);
      const row = await read(id);
      assert.deepStrictEqual([row.bookingStatusId, row.pickupAttemptCount], [3, 0]);
      assert.deepStrictEqual((await bookingAttempt.findAll({ where: { bookingId: id }, order: [['id', 'ASC']], raw: true })).map((a) => a.attemptNumber), [1, 2, 3]);
      assert.deepStrictEqual(alerts.map((a) => a.alertType), ['pickup_failed', 'pickup_failed', 'pickup_failed', 'pickup_failed_by_us']);
      // The customer's own three misses still cancel it.
      for (const n of [1, 2, 3]) {
        await booking.update({ bookingStatusId: 5, pickupRescheduleRequired: false, ...slot('collection', ...ON_TIME) }, { where: { id } });
        await noShow.openAttempt({ bookingId: id, attemptType: 'pickup', driverId: DRIVER });
        assert.strictEqual((await fail(id)).outcome, n === 3 ? 'cancelled' : 'reschedule_required');
      }
      assert.strictEqual((await read(id)).bookingStatusId, 19);
    });
    await check('a visit marked before the slot does not use up the free no-show', async () => {
      const noShowRules = { autoForgiveFirstNoShow: true, autoForgiveCount: 1, autoForgivePeriod: 90 };
      const early = await make({ bookingStatusId: 5, collectionDate: day(2), collectionTimeFrom: '10:00:00', collectionTimeTo: '11:00:00' }, { noShow: noShowRules });
      await atDoor(early, 'pickup');
      assert.strictEqual((await fail(early)).fee.policyApplied, 'before_window');
      for (const expected of [0, 10]) {
        const id = await make({ bookingStatusId: 5 }, { noShow: noShowRules });
        await atDoor(id, 'pickup');
        assert.strictEqual(Number((await fail(id)).fee.feeAmount), expected);
      }
    });
    for (const code of ['bag_not_found', 'no_access_no_answer']) {
      await check(`${code}: call first, then the fee`, async () => {
        const id = await make({ bookingStatusId: 5 });
        await atDoor(id, 'pickup');
        contacted = false;
        await assert.rejects(fail(id, 'pickup', code), /Call or message the customer first/);
        assert.strictEqual((await read(id)).bookingStatusId, 5);
        contacted = true;
        assert.strictEqual(Number((await fail(id, 'pickup', code)).fee.feeAmount), 10);
      });
    }
    await check('missed delivery: the fee, then a free new time; storage counts only the customer’s', async () => {
      const rule = { isActive: true, freeDays: 1, dailyFee: 1, maxFee: 20 };
      const later = new Date(Date.now() + 5 * 86400000 - 3600000);
      for (const [code, fee, stored] of [['customer_not_home', 10, 4], ['driver_emergency', 0, null]]) {
        pushes.length = 0;
        const id = await make({ bookingStatusId: 14, invoiceStatus: 'finalized', ...slot('delivery', ...ON_TIME) }, { storage: rule });
        await atDoor(id, 'delivery');
        assert.strictEqual(Number((await fail(id, 'delivery', code)).fee.feeAmount), fee);
        assert.strictEqual(told(customer.id)[0].title, fee ? 'We missed you at delivery' : 'Sorry, we could not deliver');
        const info = await storage.computeForBooking(id, { now: later });
        assert.strictEqual(info ? info.amount : null, stored, code);
        assert.strictEqual(Number((await move(id, { rescheduleType: 'delivery' })).rescheduleCharge), 0);
        assert.strictEqual((await read(id)).bookingStatusId, 12);
      }
    });
  } finally {
    const where = { bookingId: ids };
    if (models.customerOutstandingFee) await models.customerOutstandingFee.destroy({ where: { customerId: people }, force: true }).catch(() => {});
    for (const name of ['agentComplianceEvent', 'agentOrderComplianceEvent', 'cancelBooking', 'bookingNotification', 'wallet']) if (models[name]?.rawAttributes?.bookingId) await models[name].destroy({ where, force: true }).catch(() => {});
    for (const m of [bookingAttempt, bookingAssignmentEvent, customerSelectedService, billingDetails, bookingHistory, bookingReschedule]) await m.destroy({ where, force: true });
    await booking.destroy({ where: { id: ids }, force: true });
    await users.destroy({ where: { id: people }, force: true });
  }
  console.log(failures.length ? `${failures.length} failed` : 'fairFees: all tests passed');
  process.exit(failures.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
