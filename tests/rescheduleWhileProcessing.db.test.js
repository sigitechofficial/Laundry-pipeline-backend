'use strict';

/**
 * While the items are being cleaned (status 11) the customer can still move the delivery (local
 * database): the collection, the services, the amount and the status stay, the shop and the
 * delivery driver hear the new time, it is free because no driver has set off, a day before the items are
 * ready is refused, and the order can still not be cancelled.
 * Makes its own customer and orders and removes them. No push, e-mail or charge leaves it.
 */
require('dotenv').config();
const assert = require('assert');
const path = require('path');
const pushes = [];
const notification = require('../utils/notification');
notification.sendNotification = async (userId, title, body) => { pushes.push({ userId, title, body }); return { sent: false }; };
const socketFile = require.resolve(path.join(__dirname, '..', 'socket_io'));
require.cache[socketFile] = { id: socketFile, filename: socketFile, loaded: true, exports: { sendEvent: async () => {}, getIO: () => null } };

const models = require('../models');
const service = require('../services/Customer/rescheduleBookingService');
const cancelService = require('../services/Customer/cancelBookingService');
const orders = require('../services/Customer/customerOrderService');
const { booking, users, customerSelectedService, billingDetails, bookingHistory, bookingReschedule, addressDb } = models;
const { Op } = models.Sequelize;

(async () => {
  if (process.env.NODE_ENV === 'production') throw new Error('Local databases only');
  const policy = { rescheduleConfig: { isActive: true, atPickupAbsoluteAmount: 3, atDeliveryAbsoluteAmount: 7 } };
  service.getActiveReschedulePolicy = async () => policy;

  const template = await booking.findOne({ where: { laundryShopId: { [Op.ne]: null } }, order: [['id', 'DESC']] });
  const base = await users.findByPk(template.customerId);
  const slow = (await models.service.findAll({ where: { status: true }, raw: true }))
    .map((s) => ({ ...s, days: require('../utils/turnaroundTime').parseTimeRequiredDays(s.timeRequired) }))
    .sort((a, b) => b.days - a.days)[0];
  const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  const person = (n) => users.create({ firstName: n, lastName: 'Test', email: `${n}-${Date.now()}@example.test`, userTypeId: base.userTypeId, status: true });
  const customer = await person('processing-customer');
  const driver = await person('processing-driver');
  const shop = await addressDb.findByPk(template.adminAssignedShopId || template.laundryShopId, { attributes: ['userId'], raw: true });
  const ids = [];
  const make = async (over = {}) => {
    const { id: _i, orderTrackId: _t, createdAt: _c, updatedAt: _u, deletedAt: _d, ...rest } = template.get({ plain: true });
    const b = await booking.create({
      ...rest, customerId: customer.id, bookingStatusId: 11, invoiceStatus: 'finalized', paymentConfirmed: false, paymentType: 'cash', paymentMethodId: null,
      pickupAttemptCount: 0, pickupRescheduleRequired: false, rescheduledCount: 0, rescheduleCharge: 0, policySnapshot: null, orderAmount: 42,
      driverId: null, deliveryDriverId: driver.id, collectionDate: day(-1), collectionTimeFrom: '09:00', collectionTimeTo: '10:00',
      deliveryDate: day(slow.days + 1), deliveryTimeFrom: '09:00', deliveryTimeTo: '10:00', ...over,
    });
    ids.push(b.id);
    await billingDetails.create({ bookingId: b.id, total: 42 });
    await customerSelectedService.create({ bookingId: b.id, serviceId: slow.id, date: day(0), time: '09:00:00', status: true, items: 4 });
    return b.id;
  };
  const read = (id) => booking.findByPk(id, { raw: true });
  const iso = (v) => String(v instanceof Date ? v.toISOString() : v).slice(0, 10);
  // An older app sends a full reschedule with a collection of its own: it must be ignored.
  const move = (id, deliveryDate, rescheduleType = 'full') => service.rescheduleCustomerBooking(id, customer.id, {
    collectionDate: day(2), collectionTimeFrom: '15:00', collectionTimeTo: '16:00',
    deliveryDate, deliveryTimeFrom: '18:00', deliveryTimeTo: '19:00', rescheduleType,
  }, 'test', [{ serviceId: 999999 }], []);

  const failures = [];
  const check = async (name, fn) => {
    pushes.length = 0;
    try { await fn(); console.log(`ok   ${name}`); } catch (e) { failures.push(name); console.log(`FAIL ${name}: ${String(e.message).slice(0, 400)}`); }
  };

  try {
    for (const type of ['delivery', 'full']) {
      await check(`only the delivery moves (${type})`, async () => {
        const id = await make();
        const before = await read(id);
        const target = day(slow.days + 5);
        await move(id, target, type);
        const after = await read(id);
        assert.strictEqual(iso(after.deliveryDate), target);
        assert.strictEqual(String(after.deliveryTimeFrom).slice(0, 5), '18:00');
        assert.strictEqual(after.bookingStatusId, 11);
        assert.strictEqual(iso(after.collectionDate), iso(before.collectionDate));
        assert.strictEqual(String(after.collectionTimeFrom).slice(0, 5), '09:00');
        assert.strictEqual(Number(after.orderAmount), 42);
        assert.strictEqual(after.invoiceStatus, 'finalized');
        assert.strictEqual(Number(after.rescheduleCharge), 0, 'no driver has set off: free');
        const lines = await customerSelectedService.findAll({ where: { bookingId: id }, raw: true });
        assert.deepStrictEqual(lines.map((l) => [l.serviceId, l.items]), [[slow.id, 4]]);
        const log = await bookingReschedule.findOne({ where: { bookingId: id }, raw: true });
        assert.strictEqual(log.phase, 'delivery');
        const told = new Set(pushes.map((p) => Number(p.userId)));
        assert.deepStrictEqual(told, new Set([driver.id, Number(shop.userId)]));
        for (const p of pushes) { assert.strictEqual(p.title, 'New delivery time'); assert(p.body.includes(target) && p.body.includes('18:00'), p.body); }
      });
    }
    await check('a day before the items are ready is refused', async () => {
      assert(slow.days >= 2, `needs a local service of 2 days or more (has ${slow.days})`);
      const id = await make({ collectionDate: day(0) });
      await assert.rejects(move(id, day(1)), /Delivery must be on or after/);
      assert.strictEqual((await read(id)).rescheduledCount, 0);
    });
    await check('the order page says what is possible', async () => {
      const id = await make();
      const details = await orders.bookingDetailsById({ bookingId: id, userId: customer.id });
      const data = details.data || details;
      assert.strictEqual(data.rescheduleSummary.canReschedule, true);
      assert.strictEqual(data.rescheduleSummary.deliveryOnly, true);
      assert.strictEqual(data.rescheduleSummary.feePreview.rescheduleCharge, 0);
      assert.strictEqual(data.rescheduleSummary.earliestDeliveryDate, day(slow.days - 1));
      assert.strictEqual(data.cancellationSummary.canCancel, false);
      assert.match(data.cancellationSummary.cancelBlockedReason, /already being cleaned/);
    });
    await check('it can still not be cancelled', async () => {
      const id = await make();
      await assert.rejects(cancelService.cancelCustomerBooking(id, customer.id, null, 'x'), /Cannot cancel/);
      assert.strictEqual((await read(id)).bookingStatusId, 11);
    });
    for (const status of [16, 17, 19]) {
      await check(`status ${status} stays closed`, async () => {
        const id = await make({ bookingStatusId: status });
        await assert.rejects(move(id, day(slow.days + 5)), /Cannot reschedule/);
      });
    }
    await check('before collection the driver hears of it as before', async () => {
      const id = await make({ bookingStatusId: 3, invoiceStatus: 'none', driverId: driver.id, collectionDate: day(1) });
      await service.rescheduleCustomerBooking(id, customer.id, { collectionDate: day(2), collectionTimeFrom: '15:00', collectionTimeTo: '16:00', deliveryDate: day(slow.days + 5), deliveryTimeFrom: '18:00', deliveryTimeTo: '19:00', rescheduleType: 'full' }, 'test');
      assert.deepStrictEqual(pushes.map((p) => [Number(p.userId), p.title]), [[driver.id, 'Booking rescheduled by customer']]);
      assert.strictEqual(Number((await read(id)).rescheduleCharge), 0);
    });
  } finally {
    const where = { bookingId: ids };
    if (models.customerOutstandingFee) await models.customerOutstandingFee.destroy({ where, force: true }).catch(() => {});
    for (const m of [customerSelectedService, billingDetails, bookingHistory, bookingReschedule]) await m.destroy({ where, force: true });
    await booking.destroy({ where: { id: ids }, force: true });
    await users.destroy({ where: { id: [customer.id, driver.id] }, force: true });
  }
  console.log(failures.length ? `${failures.length} failed` : 'rescheduleWhileProcessing: all tests passed');
  process.exit(failures.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
