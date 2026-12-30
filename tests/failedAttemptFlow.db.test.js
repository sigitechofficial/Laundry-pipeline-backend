'use strict';

/**
 * A failed pickup / delivery on a real (local) database:
 *  - the job goes back to the shop owner (audit 'attempt_failed'), the driver keeps it in history;
 *  - nobody can press On the way / Arrived until the customer picks a new time;
 *  - the customer's new time is pushed to the owner;
 *  - the data fix puts orders stuck on "Out for PickUp" back to Awaiting Collection.
 * Makes its own customer, driver and orders and removes them. No push, e-mail or charge leaves it.
 */
require('dotenv').config();
const assert = require('assert');
const path = require('path');
const pushes = [];
const notification = require('../utils/notification');
notification.sendNotification = async (id, title, body) => { pushes.push({ id: Number(id), title, body }); return { sent: false }; };
const socketFile = require.resolve(path.join(__dirname, '..', 'socket_io'));
require.cache[socketFile] = { id: socketFile, filename: socketFile, loaded: true, exports: { sendEvent: async () => {}, getIO: () => null } };

const models = require('../models');
const settings = require('../services/Admin/runtimeSettingsService');
const service = require('../services/Agent/noShowEnforcementService');
const driverManagement = require('../services/Agent/driverManagementService');
const orderManagement = require('../services/Agent/orderManagementService');
const rescheduleService = require('../services/Customer/rescheduleBookingService');
const agents = require('../controllers/Agent/agents');
const unstick = require('../migrations/20261230120000-unstick-failed-pickups');

const { booking, bookingAttempt, bookingAssignmentEvent, users, addressDb } = models;
const { Op } = models.Sequelize;

(async () => {
  if (process.env.NODE_ENV === 'production') throw new Error('Local databases only');
  service._sendCustomerAttemptFailureEmail = async () => {};
  require('../services/Agent/attemptFailInstructionService').validateFailComplianceAck = async () => ({ setId: null, version: null, snapshot: null });
  service._collectAttemptFee = async () => ({ stripeChargeResult: null, stripeChargeError: null, stripeCharged: false });
  service.resolveNoShowPolicy = async () => ({ id: null, noShowConfig: { enableForPickup: true, enableForDelivery: true, feeType: 'absolute', pickupNoShowFee: 0, deliveryNoShowFee: 0, currency: 'GBP', graceMinutesOnSite: 0 } });
  const realBool = settings.getBoolean;
  settings.getBoolean = async (k) => (k === 'geofenceBypassEnabled' || k === 'noShowBypassEnabled' ? true : realBool(k));

  const template = await booking.findOne({ where: { laundryShopId: { [Op.ne]: null } }, order: [['id', 'DESC']] });
  const shop = await addressDb.findByPk(template.laundryShopId, { attributes: ['id', 'userId'] });
  const OWNER = Number(shop.userId);
  const base = (await users.findByPk(template.customerId)).get({ plain: true });
  const stamp = Date.now();
  const customer = await users.create({ firstName: 'Fail', lastName: 'Test', email: `fail-${stamp}@example.test`, userTypeId: base.userTypeId, status: true });
  const driver = await users.create({ firstName: 'Ali', lastName: 'Driver', email: `fail-drv-${stamp}@example.test`, userTypeId: base.userTypeId, roleId: 6, employeeOff: OWNER, classifiedAsId: 1, status: true });
  const DRIVER = Number(driver.id);
  const orders = [];
  const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  const make = async (fields, attempt) => {
    const { id: _i, orderTrackId: _t, createdAt: _c, updatedAt: _u, deletedAt: _d, ...rest } = template.get({ plain: true });
    const b = await booking.create({
      ...rest, customerId: customer.id, paymentConfirmed: false, paymentType: 'cash', pickupAttemptCount: 0, deliveryAttemptCount: 0,
      maxPickupAttempts: 3, pickupRescheduleRequired: false, noShowFeeAccrued: 0, policySnapshot: null,
      collectionDate: day(-1), collectionTimeFrom: '09:00', collectionTimeTo: '10:00', ...fields,
    });
    orders.push(b.id);
    if (attempt) await bookingAttempt.create({ bookingId: b.id, attemptNumber: 1, status: 'arrived', arrivedAt: new Date(Date.now() - 3600000), feeAmount: 0, feeCurrency: 'GBP', driverId: DRIVER, ...attempt });
    return b.id;
  };
  const fail = (id, attemptType) => service.markAttemptFailed({
    bookingId: id, attemptType, reasonNote: 'test', driverLat: 51.5, driverLng: -0.1, actorUserId: DRIVER,
    wallClock: { date: day(0), time: '10:30' },
  }).catch(async (e) => {
    // Some zones need a reason picked from the list.
    const opts = await service.getAttemptOptions(id, attemptType, {});
    const reason = (opts.failReasons || []).find((r) => !r.requiresNote) || (opts.failReasons || [])[0] || {};
    if (!reason.id) throw e;
    return service.markAttemptFailed({ bookingId: id, attemptType, reasonId: reason.id, reasonNote: 'test', driverLat: 51.5, driverLng: -0.1, actorUserId: DRIVER, wallClock: { date: day(0), time: '10:30' } });
  });
  const call = (handler, bookingId) => handler(
    { params: { bookingId: String(bookingId) }, body: {}, user: { id: DRIVER, roleId: 6 }, actorUserId: DRIVER, headers: {} },
    { status() { return this; }, json(b) { this.body = b; return this; }, send(b) { this.body = b; return this; } }
  );

  try {
    // 1. Ali's pickup fails: the job is the owner's again, Ali's attempt stays his.
    const p = await make({ bookingStatusId: 5, driverId: DRIVER }, { attemptType: 'pickup' });
    pushes.length = 0;
    const out = await fail(p, 'pickup');
    assert.strictEqual(out.outcome, 'reschedule_required');
    assert.strictEqual(out.jobReturnedToShop, true);
    let row = await booking.findByPk(p);
    assert.strictEqual(row.bookingStatusId, 3);
    assert.strictEqual(Boolean(row.pickupRescheduleRequired), true);
    assert.strictEqual(Number(row.driverId), OWNER, 'pickup is back with the shop owner');
    const ev = await bookingAssignmentEvent.findOne({ where: { bookingId: p }, order: [['id', 'DESC']] });
    assert.deepStrictEqual(
      [ev.action, ev.source, ev.assignmentType, Number(ev.fromUserId), Number(ev.toUserId), Number(ev.actedByUserId)],
      ['unassign', 'attempt_failed', 'pickup', DRIVER, OWNER, DRIVER]
    );
    assert.ok(pushes.some((x) => x.id === OWNER && x.title === 'Pickup failed — back with you'), JSON.stringify(pushes));
    const attempt = await bookingAttempt.findOne({ where: { bookingId: p } });
    assert.strictEqual(attempt.status, 'failed');
    assert.strictEqual(Number(attempt.driverId), DRIVER);
    // Ali's history still lists the order he tried.
    const mine = await booking.findAll({ where: { id: p, ...orderManagement._staffOrderHistoryScope(DRIVER) }, attributes: ['id'] });
    assert.strictEqual(mine.length, 1, 'failed attempt stays in the driver history');
    // ... and the list the app shows him really has it (all and pickup_failed).
    for (const status of ['all', 'pickup_failed']) {
      const page = await orderManagement.getOrderHistory(OWNER, { staffUserId: DRIVER, status, limit: 100 });
      const listed = page.orders.find((o) => Number(o.id) === Number(p));
      assert.ok(listed, `listed under ${status}`);
      assert.strictEqual(listed.staffHistory.title, 'Pickup failed');
      assert.strictEqual(Number(listed.driverId), DRIVER, 'installed apps list it only when the leg names him');
      assert.ok(listed.pickupStaffName);
    }

    // 2. No new trip on the old slot: On the way is refused with a code the apps understand.
    await assert.rejects(call(agents.agentBookingStatusOnTheWay, p), (e) => e.details?.code === 'AWAITING_CUSTOMER_RESCHEDULE' && /reschedules this order/.test(e.message));
    assert.strictEqual((await booking.findByPk(p)).bookingStatusId, 3, 'status unchanged');
    // An order already stuck on "Out for PickUp" cannot go to Arrived either.
    const stuck = await make({ bookingStatusId: 4, driverId: DRIVER, pickupRescheduleRequired: true, pickupAttemptCount: 1 }, { attemptType: 'pickup', status: 'failed' });
    await assert.rejects(call(agents.driverStatusArrived, stuck), (e) => e.details?.code === 'AWAITING_CUSTOMER_RESCHEDULE');
    assert.strictEqual(await bookingAttempt.count({ where: { bookingId: stuck, status: 'arrived' } }), 0, 'no new attempt opened');

    // Nobody can be sent on the old slot; the owner keeping it changes nothing.
    const assign = (bookingId, assignmentType, driverId = DRIVER) => driverManagement.assignBookingStaff({ bookingId, driverId, assignmentType }, OWNER);
    const refused = (e) => e.details?.code === 'AWAITING_CUSTOMER_RESCHEDULE' && /after the customer picks a new time/.test(e.message);
    for (const type of ['pickup', 'both']) await assert.rejects(assign(p, type), refused);
    assert.strictEqual(Number((await booking.findByPk(p)).driverId), OWNER, 'still with the shop');
    assert.strictEqual((await assign(p, 'pickup', OWNER)).unchanged, true);
    assert.strictEqual((await driverManagement.getStaffJobs(OWNER)).jobs.find((j) => Number(j.id) === Number(p)).pickupRescheduleRequired, true);

    // 3. The customer picks a new time: the owner hears it and who should go.
    pushes.length = 0;
    row = await booking.findByPk(p);
    await rescheduleService._notifyAssignedAgentOnReschedule(row.get({ plain: true }), { afterFailedLeg: 'pickup', newSlot: '2026-12-31 09:00–10:00' });
    assert.deepStrictEqual(pushes.map((x) => [x.id, x.title]), [[OWNER, 'New pickup time — assign a driver']]);
    assert.match(pushes[0].body, /New time: 2026-12-31 09:00–10:00\. Assign a driver who is free then\./);
    // A plain reschedule still goes to the assigned driver only.
    pushes.length = 0;
    await rescheduleService._notifyAssignedAgentOnReschedule({ ...row.get({ plain: true }), driverId: DRIVER });
    assert.deepStrictEqual(pushes.map((x) => [x.id, x.title]), [[DRIVER, 'Booking rescheduled by customer']]);

    // With the new time the same driver can be assigned again.
    await booking.update({ pickupRescheduleRequired: false }, { where: { id: p } });
    await assign(p, 'pickup');
    assert.strictEqual(Number((await booking.findByPk(p)).driverId), DRIVER);

    // 4. Not moved when the owner did the pickup, or when someone reassigned it meanwhile.
    const own = await make({ bookingStatusId: 3, driverId: OWNER });
    assert.strictEqual((await driverManagement.releaseLegAfterFailedAttempt({ bookingId: own, attemptType: 'pickup' })).released, false);
    assert.strictEqual(await bookingAssignmentEvent.count({ where: { bookingId: own } }), 0);

    // 5. Delivery fails: the delivery job goes back to the owner too.
    const d = await make({ bookingStatusId: 14, driverId: OWNER, deliveryDriverId: DRIVER, pickupAttemptCount: 0, deliveryDate: day(-1), deliveryTimeFrom: '09:00', deliveryTimeTo: '10:00' }, { attemptType: 'delivery' });
    service._unpaidCashAtDelivery = async () => null;
    const dOut = await fail(d, 'delivery');
    assert.strictEqual(dOut.outcome, 'delivery_failed');
    assert.strictEqual(dOut.jobReturnedToShop, true);
    row = await booking.findByPk(d);
    assert.strictEqual(row.bookingStatusId, 15);
    assert.strictEqual(Number(row.deliveryDriverId), OWNER);
    assert.strictEqual(Number(row.driverId), OWNER, 'pickup leg untouched');
    await assert.rejects(assign(d, 'delivery'), refused);
    assert.strictEqual(Number((await booking.findByPk(d)).deliveryDriverId), OWNER);
    const dList = (await orderManagement.getOrderHistory(OWNER, { staffUserId: DRIVER, status: 'delivery_failed', limit: 100 })).orders;
    const dItem = dList.find((o) => Number(o.id) === Number(d));
    assert.strictEqual(dItem?.staffHistory.title, 'Delivery failed');
    assert.strictEqual(Number(dItem.deliveryDriverId), DRIVER);

    // 6. Data fix: stuck orders go back to Awaiting Collection and the stray open attempt closes.
    const stuck2 = await make({ bookingStatusId: 5, driverId: DRIVER, pickupRescheduleRequired: true, pickupAttemptCount: 1 }, { attemptType: 'pickup', status: 'arrived' });
    const fine = await make({ bookingStatusId: 4, driverId: DRIVER, pickupRescheduleRequired: false });
    await unstick.up(models.sequelize.getQueryInterface());
    assert.strictEqual((await booking.findByPk(stuck)).bookingStatusId, 3);
    assert.strictEqual((await booking.findByPk(stuck2)).bookingStatusId, 3);
    assert.strictEqual((await bookingAttempt.findOne({ where: { bookingId: stuck2 } })).status, 'superseded');
    assert.strictEqual((await booking.findByPk(fine)).bookingStatusId, 4, 'a normal trip is left alone');

    console.log('failedAttemptFlow: all tests passed');
  } finally {
    await bookingAttempt.destroy({ where: { bookingId: orders }, force: true });
    await bookingAssignmentEvent.destroy({ where: { bookingId: orders } });
    await models.bookingHistory.destroy({ where: { bookingId: orders }, force: true });
    for (const name of ['agentComplianceEvent', 'agentOrderComplianceEvent', 'adminAlert']) if (models[name]) await models[name].destroy({ where: { bookingId: orders }, force: true }).catch(() => {});
    await booking.destroy({ where: { id: orders }, force: true });
    await users.destroy({ where: { id: [customer.id, driver.id] }, force: true });
  }
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
