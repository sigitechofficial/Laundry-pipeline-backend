'use strict';

/**
 * "Customer not available" outside the booked window (Runtime checks), on a real (local) database.
 * Makes its own order and customer and removes them. No push, e-mail or charge leaves this test.
 */
require('dotenv').config();
const assert = require('assert');
const notification = require('../utils/notification');
notification.sendNotification = async () => ({ sent: false });
const models = require('../models');
const settings = require('../services/Admin/runtimeSettingsService');
const service = require('../services/Agent/noShowEnforcementService');

const { booking, bookingAttempt, users } = models;
const { Op } = models.Sequelize;

(async () => {
  if (process.env.NODE_ENV === 'production') throw new Error('Local databases only');
  service._sendCustomerAttemptFailureEmail = async () => {};
  require('../services/Agent/attemptFailInstructionService').validateFailComplianceAck = async () => ({ setId: null, version: null, snapshot: null });
  const charged = [];
  service._collectAttemptFee = async ({ feeResult }) => { charged.push(feeResult.feeAmount); return { stripeChargeResult: null, stripeChargeError: null, stripeCharged: false }; };
  service.resolveNoShowPolicy = async () => ({ id: null, noShowConfig: { enableForPickup: true, feeType: 'absolute', pickupNoShowFee: 5, currency: 'GBP', graceMinutesOnSite: 15 } });
  // The place is not what is tested: the geofence is off for the test's own calls.
  const real = settings.getBoolean;
  let bypass = false;
  let minutes = 5;
  const realInt = settings.getInteger;
  settings.getBoolean = async (k) => (k === 'noShowBypassEnabled' ? bypass : k === 'geofenceBypassEnabled' ? true : real(k));
  settings.getInteger = async (k) => (k === 'noShowBypassMinutes' ? minutes : realInt(k));

  const template = await booking.findOne({ where: { laundryShopId: { [Op.ne]: null } }, order: [['id', 'DESC']] });
  const base = (await users.findByPk(template.customerId)).get({ plain: true });
  const customer = await users.create({ firstName: 'Early', lastName: 'Test', email: `early-${Date.now()}@example.test`, userTypeId: base.userTypeId, status: true });
  const orders = [];
  const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  const arrived = async (collectionDate, minutesAgo) => {
    const { id: _i, orderTrackId: _t, createdAt: _c, updatedAt: _u, deletedAt: _d, ...rest } = template.get({ plain: true });
    const b = await booking.create({
      ...rest, customerId: customer.id, paymentConfirmed: false, bookingStatusId: 5, pickupAttemptCount: 0, pickupRescheduleRequired: false,
      noShowFeeAccrued: 0, policySnapshot: null, collectionDate, collectionTimeFrom: '12:00', collectionTimeTo: '13:00',
    });
    orders.push(b.id);
    await bookingAttempt.create({ bookingId: b.id, attemptType: 'pickup', attemptNumber: 1, status: 'arrived', arrivedAt: new Date(Date.now() - minutesAgo * 60000), feeAmount: 0, feeCurrency: 'GBP' });
    return b.id;
  };
  const options = (id) => service.getAttemptOptions(id, 'pickup', {});
  const fail = async (id) => {
    const reason = (await options(id)).failReasons.find((r) => r.requiresCompliance) || {};
    return service.markAttemptFailed({ bookingId: id, attemptType: 'pickup', reasonId: reason.id, reasonNote: 'test', driverLat: 51.5, driverLng: -0.1, wallClock: { date: day(0), time: '10:00' } });
  };
  try {
    // Off: the app is told why, and the button stays locked.
    const next = await arrived(day(3), 20);
    let o = await options(next);
    assert.strictEqual(o.canMarkFailed, false);
    assert.match(o.waitMessage, /^The collection window starts on \w{3} \d+ \w{3} at 12:00\./);
    assert.strictEqual('beforeWindow' in o, false);
    await assert.rejects(fail(next), /window starts on/);

    // On: after the admin's minutes, on a day to come. No fee, and a free new time.
    bypass = true;
    minutes = 30;
    o = await options(next);
    assert.strictEqual(o.canMarkFailed, false);
    assert.strictEqual(o.graceMinutes, 30);
    assert.strictEqual(o.waitMessage, null);
    assert.ok(o.graceSecondsRemaining > 500 && o.graceSecondsRemaining <= 600, String(o.graceSecondsRemaining));
    await assert.rejects(fail(next), /Wait \d+s or 30 minutes/);
    minutes = 5;
    o = await options(next);
    assert.strictEqual(o.canMarkFailed, true);
    assert.strictEqual(o.feePreview.amount, 0);
    const early = await fail(next);
    assert.strictEqual(early.fee.feeAmount, 0);
    assert.strictEqual(early.fee.policyApplied, 'before_window');
    const row = await booking.findByPk(next);
    assert.strictEqual(row.bookingStatusId, 3);
    assert.strictEqual(Boolean(row.pickupRescheduleRequired), true);
    assert.strictEqual(Boolean(row.pickupDriverLate), true);

    // A day that has passed: five minutes instead of the policy's fifteen.
    const past = await arrived(day(-3), 6);
    assert.strictEqual((await options(past)).canMarkFailed, true);
    bypass = false;
    assert.strictEqual((await options(past)).canMarkFailed, false);
    bypass = true;
    await fail(past);
    assert.deepStrictEqual(charged, [0, 0]);
    console.log('noShowBypass: all tests passed');
  } finally {
    await bookingAttempt.destroy({ where: { bookingId: orders }, force: true });
    await models.bookingHistory.destroy({ where: { bookingId: orders }, force: true });
    for (const name of ['agentComplianceEvent', 'agentOrderComplianceEvent']) if (models[name]) await models[name].destroy({ where: { bookingId: orders }, force: true });
    await booking.destroy({ where: { id: orders }, force: true });
    await users.destroy({ where: { id: customer.id }, force: true });
  }
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
