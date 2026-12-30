'use strict';

/**
 * Moving the time of an order (local database) changes the time only: the customer's services,
 * item counts, wash preferences with their notes, and the order amount stay. The app sends the
 * order's own services back, sometimes without preferences and sometimes not all of them; that
 * used to delete and rebuild the order's services and lose the preferences.
 * Makes its own customer and orders and removes them. No push, e-mail or charge leaves it.
 */
require('dotenv').config();
const assert = require('assert');
const path = require('path');
const notification = require('../utils/notification');
notification.sendNotification = async () => ({ sent: false });
const socketFile = require.resolve(path.join(__dirname, '..', 'socket_io'));
require.cache[socketFile] = { id: socketFile, filename: socketFile, loaded: true, exports: { sendEvent: async () => {}, getIO: () => null } };

const models = require('../models');
const service = require('../services/Customer/rescheduleBookingService');
const { booking, users, customerSelectedService, bookingPreference, billingDetails, bookingHistory, bookingReschedule, serviceWithPreferences, preferenceValues } = models;
const { Op } = models.Sequelize;

(async () => {
  if (process.env.NODE_ENV === 'production') throw new Error('Local databases only');
  service.calculateRescheduleFee = async () => ({ rescheduleCharge: 0, currency: 'GBP', policyApplied: 'test' });
  service._notifyAssignedAgentOnReschedule = async () => {};

  const template = await booking.findOne({ where: { laundryShopId: { [Op.ne]: null } }, order: [['id', 'DESC']] });
  const base = await users.findByPk(template.customerId);
  // A offers preferences; B and OTHER are two more services.
  const offer = await serviceWithPreferences.findOne({ where: { status: true }, raw: true });
  const value = await preferenceValues.findOne({ where: { preferenceTypeId: offer.preferenceTypeId, status: true }, raw: true });
  const A = { serviceId: offer.serviceId, preferenceTypeId: offer.preferenceTypeId, valueId: value.id };
  const [B, OTHER] = (await models.service.findAll({ where: { status: true, id: { [Op.ne]: A.serviceId } }, attributes: ['id'], limit: 2, raw: true })).map((r) => ({ serviceId: r.id }));
  assert(B && OTHER, 'needs three local services');

  const customer = await users.create({ firstName: 'Resched', lastName: 'Test', email: `resched-${Date.now()}@example.test`, userTypeId: base.userTypeId, status: true });
  const orders = [];
  const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  const make = async () => {
    const { id: _i, orderTrackId: _t, createdAt: _c, updatedAt: _u, deletedAt: _d, ...rest } = template.get({ plain: true });
    const b = await booking.create({
      ...rest, customerId: customer.id, bookingStatusId: 3, invoiceStatus: 'none', paymentConfirmed: false, paymentType: 'cash',
      pickupAttemptCount: 0, pickupRescheduleRequired: false, rescheduledCount: 0, rescheduleCharge: 0, policySnapshot: null,
      orderAmount: 42, sameBagForAllServices: false, collectionDate: day(3), collectionTimeFrom: '09:00', collectionTimeTo: '10:00',
    });
    orders.push(b.id);
    await billingDetails.create({ bookingId: b.id, total: 42 });
    for (const p of [A, B]) {
      const row = await customerSelectedService.create({ bookingId: b.id, serviceId: p.serviceId, date: day(0), time: '09:00:00', status: true, items: 4, bags: 2, serviceInstruction: 'gently' });
      if (p.valueId) await bookingPreference.create({ bookingId: b.id, customerSelectedServiceId: row.id, preferenceTypeId: p.preferenceTypeId, preferenceValueId: p.valueId, preferenceInstruction: 'no bleach' });
    }
    return b.id;
  };
  const state = async (id) => {
    const b = await booking.findByPk(id, { attributes: ['orderAmount', 'sameBagForAllServices'], raw: true });
    return {
      services: await customerSelectedService.findAll({ where: { bookingId: id }, attributes: ['id', 'serviceId', 'items', 'bags', 'serviceInstruction', 'status'], order: ['id'], raw: true }),
      preferences: await bookingPreference.findAll({ where: { bookingId: id }, attributes: ['id', 'customerSelectedServiceId', 'preferenceTypeId', 'preferenceValueId', 'preferenceInstruction'], order: ['id'], raw: true }),
      total: Number((await billingDetails.findOne({ where: { bookingId: id }, raw: true })).total),
      amount: Number(b.orderAmount),
      sameBag: Boolean(b.sameBagForAllServices),
    };
  };
  const slot = { collectionDate: day(5), collectionTimeFrom: '11:00', collectionTimeTo: '12:00', deliveryDate: day(20), deliveryTimeFrom: '11:00', deliveryTimeTo: '12:00', rescheduleType: 'full' };
  const move = (id, services, preferences) => service.rescheduleCustomerBooking(id, customer.id, slot, 'test', services, preferences);
  const sent = (...list) => list.map((p) => ({ serviceId: p.serviceId, categoryId: null, subCategoryId: null, categoryCharge: 0 }));
  const prefs = (...list) => list.map((p) => ({ preferenceTypeId: p.preferenceTypeId, preferenceValueId: p.valueId, serviceId: p.serviceId }));

  const failures = [];
  const check = async (name, fn) => {
    try { await fn(); console.log(`ok   ${name}`); } catch (e) { failures.push(name); console.log(`FAIL ${name}: ${String(e.message).slice(0, 400)}`); }
  };
  const unchanged = async (services, preferences) => {
    const id = await make();
    const before = await state(id);
    await move(id, services, preferences);
    assert.deepStrictEqual(await state(id), before);
    const b = await booking.findByPk(id, { attributes: ['collectionDate', 'collectionTimeFrom', 'rescheduledCount'], raw: true });
    assert.strictEqual(new Date(b.collectionDate).toISOString().slice(0, 10), slot.collectionDate);
    assert.strictEqual(String(b.collectionTimeFrom).slice(0, 5), '11:00');
    assert.strictEqual(b.rescheduledCount, 1);
  };

  try {
    await check('installed app: same services, no preferences', () => unchanged(sent(A, B), []));
    await check('app that sends only some of the services', () => unchanged(sent(A), []));
    await check('new app: same services and preferences', () => unchanged(sent(A, B), prefs(A)));
    await check('website: no services at all', () => unchanged(undefined, undefined));
    await check('a service that is not on the order still replaces the list', async () => {
      const id = await make();
      await move(id, sent(A, OTHER), prefs(A));
      const after = await state(id);
      assert.deepStrictEqual(after.services.map((s) => s.serviceId), [A.serviceId, OTHER.serviceId]);
      assert.deepStrictEqual(after.preferences.map((p) => p.preferenceValueId), [A.valueId]);
    });
  } finally {
    const where = { bookingId: orders };
    for (const m of [bookingPreference, customerSelectedService, billingDetails, bookingHistory, bookingReschedule]) await m.destroy({ where, force: true });
    await booking.destroy({ where: { id: orders }, force: true });
    await users.destroy({ where: { id: customer.id }, force: true });
  }
  console.log(failures.length ? `${failures.length} failed` : 'rescheduleKeepsOrder: all tests passed');
  process.exit(failures.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
