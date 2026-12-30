'use strict';

/**
 * Admin alerts are kept for the bell, on a real (local) database: "I'm more than 15 min late" for a
 * pickup and a delivery. Makes its own orders and removes them. No push leaves this test.
 */
require('dotenv').config();
const assert = require('assert');
const notification = require('../utils/notification');
const pushed = [];
notification.sendNotification = async (userId, title, body, data) => { pushed.push({ userId, title, body, data }); return { sent: false, reason: 'NO_TOKENS' }; };
notification.sendNotificationToTokens = async () => ({ sent: false });
const models = require('../models');
const { sendNotificationToAdmin } = require('../services/Agent/notificationService');
const { sendAdminAlert, isAlertEnabledForAdmin, updatePreferencesForAdmin } = require('../services/Admin/adminAlertService');
const inbox = require('../services/Admin/adminAlertInboxService');

const { booking, users, adminAlert, adminNotificationPreference, zone } = models;

(async () => {
  if (process.env.NODE_ENV === 'production') throw new Error('Local databases only');
  const template = await booking.findOne({ where: { laundryShopId: { [models.Sequelize.Op.ne]: null } }, order: [['id', 'DESC']] });
  const orders = [];
  const people = [];
  const order = async (bookingStatusId, zoneId = template.zoneId) => {
    const { id: _i, orderTrackId: _t, createdAt: _c, updatedAt: _u, deletedAt: _d, ...rest } = template.get({ plain: true });
    const b = await booking.create({ ...rest, paymentConfirmed: false, bookingStatusId, zoneId });
    orders.push(b.id);
    return b;
  };
  const person = async (more) => {
    const u = await users.create({ firstName: 'Ali', lastName: 'Late', email: `late-${Date.now()}-${people.length}@example.test`, status: true, ...more });
    people.push(u.id);
    return u;
  };
  // What app versions already out send.
  const late = (b, sender) =>
    sendNotificationToAdmin('Agent Assistance Needed', `Order #${b.orderTrackId}: driver is more than 15 minutes late`, { bookingId: String(b.id), priority: 'high' }, null, sender.id);
  const got = (admin, b) => adminAlert.findAll({ where: { adminUserId: admin.id, bookingId: b.id }, order: [['id', 'ASC']] });
  const before = await adminAlert.max('id');
  try {
    const driver = await person({ userTypeId: 4 });
    const admin = await person({ userTypeId: 1 });

    const pickup = await order(4);
    const r = await late(pickup, driver);
    assert.equal(r.alertType, 'pickup_late');
    const [a] = await got(admin, pickup);
    assert.equal(a.title, 'Driver late for pickup');
    assert.ok(a.body.startsWith('Ali Late is more than 15 minutes late for the pickup of order #'), a.body);
    assert.equal(a.priority, 'high');
    assert.equal(a.readAt, null);
    const push = pushed.find((p) => p.userId === admin.id);
    assert.equal(push.data.alertId, String(a.id), 'the push names the alert, so it is not shown twice');

    // Tapped again: one alert, until it was read.
    await late(pickup, driver);
    assert.equal((await got(admin, pickup)).length, 1);
    assert.equal((await inbox.list(admin.id)).unread, 1);
    assert.equal((await inbox.markRead(admin.id, a.id)).unread, 0);
    await late(pickup, driver);
    assert.equal((await got(admin, pickup)).length, 2);

    // Delivery, from "processing" (looking at the order) to "out for delivery".
    for (const status of [11, 13]) {
      const b = await order(status);
      await late(b, driver);
      assert.equal((await got(admin, b))[0].title, 'Driver late for delivery');
    }

    // Only my own can be marked read; without an id all of mine.
    const other = await person({ userTypeId: 1 });
    const mine = (await got(admin, pickup))[1];
    await inbox.markRead(other.id, mine.id);
    assert.equal((await mine.reload()).readAt, null);
    assert.equal((await inbox.markRead(admin.id)).unread, 0);

    // Switched off by this admin: not kept for them, still for the others.
    await updatePreferencesForAdmin(admin.id, { pickup_late: false });
    assert.equal(await isAlertEnabledForAdmin(admin.id, 'pickup_late'), false);
    const quiet = await order(4);
    await late(quiet, driver);
    assert.equal((await got(admin, quiet)).length, 0);
    assert.equal((await got(other, quiet)).length, 1);

    // Staff of one zone: only that zone's orders.
    const zones = await zone.findAll({ limit: 2, attributes: ['id'] });
    if (zones.length === 2) {
      const staff = await person({ userTypeId: 1, adminZoneId: zones[0].id });
      const [here, there] = [await order(4, zones[0].id), await order(4, zones[1].id)];
      await late(here, driver);
      await late(there, driver);
      assert.equal((await got(staff, here)).length, 1);
      assert.equal((await got(staff, there)).length, 0);
    }

    // Other alerts keep their own words, and "late" inside a word is not late.
    await sendAdminAlert({ title: 'Template updated', body: 'Related order', bookingId: quiet.id });
    assert.equal((await got(other, quiet))[1].alertType, 'agent_assistance');
    console.log('admin alert inbox: ok');
  } finally {
    await adminAlert.destroy({ where: { id: { [models.Sequelize.Op.gt]: before || 0 } } });
    await adminNotificationPreference.destroy({ where: { adminUserId: people } });
    await booking.destroy({ where: { id: orders }, force: true });
    await users.destroy({ where: { id: people }, force: true });
  }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
