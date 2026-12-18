'use strict';

/**
 * Assigning shop staff to a job, against the local database:
 * closed orders refused, pickup refused once collected, same person refused (owner keeps it quietly),
 * and each staff member's open jobs in the Assign list.
 * Run: npm run test:assign-staff. Puts the order back and removes what it made.
 */
const assert = require('assert');
const models = require('../models');
const service = require('../services/Agent/driverManagementService');

const { booking, users, addressDb, bookingAssignmentEvent, bookingHistory, sequelize } = models;
const { Op } = require('sequelize');

(async () => {
  const made = { users: [] };
  let row = null;
  let saved = null;
  let since = null;
  let ok = false;
  try {
    const shop = await addressDb.findOne({ where: { addressType: 'LaundaryShopAddress', userId: { [Op.ne]: null } }, order: [['id', 'ASC']] });
    assert.ok(shop, 'a local shop exists');
    const ownerId = Number(shop.userId);
    row = await booking.findOne({ where: { laundryShopId: shop.id, deletedAt: null }, order: [['id', 'DESC']] });
    assert.ok(row, 'the shop has an order');
    saved = { bookingStatusId: row.bookingStatusId, driverId: row.driverId, deliveryDriverId: row.deliveryDriverId };
    since = new Date(Date.now() - 1000);

    const tag = Date.now();
    const mk = async (first) => {
      const u = await users.create({
        firstName: first, lastName: 'Assign', email: `assign-${first.toLowerCase()}-${tag}@example.test`,
        password: 'x', classifiedAsId: 1, roleId: 6, employeeOff: ownerId, status: true,
      });
      made.users.push(u.id);
      return u;
    };
    const ali = await mk('Ali');
    const sara = await mk('Sara');
    const set = (fields) => booking.update(fields, { where: { id: row.id } });
    const assign = (staffId, assignmentType = 'pickup', extra = {}) =>
      service.assignBookingStaff({ bookingId: row.id, staffId, assignmentType, ...extra }, ownerId, ownerId);
    const refused = async (fn, re) => {
      await assert.rejects(fn, (e) => re.test(e.message) || assert.fail(`message was: ${e.message}`));
    };

    // Awaiting collection, held by the owner.
    await set({ bookingStatusId: 3, driverId: ownerId, deliveryDriverId: ownerId });
    const first = await assign(ali.id);
    assert.deepStrictEqual(first.assignedLegs, ['pickup']);
    assert.strictEqual(Number((await booking.findByPk(row.id)).driverId), ali.id);

    // Same person again: refused with their name, no new audit row.
    const before = await bookingAssignmentEvent.count({ where: { bookingId: row.id } });
    await refused(() => assign(ali.id), /^Ali Assign already has this job\.$/);
    assert.strictEqual(await bookingAssignmentEvent.count({ where: { bookingId: row.id } }), before);

    // Owner taking a job they already hold keeps it quietly (post-accept "I'll do it myself").
    await set({ driverId: ownerId });
    const kept = await service.agentPickupOrderBySelf({ bookingId: row.id, assignmentType: 'pickup' }, ownerId, ownerId);
    assert.strictEqual(kept.unchanged, true);
    assert.strictEqual(kept.message, 'This job is with you');

    // Delivery is still too early at status 3.
    await refused(() => assign(sara.id, 'delivery'), /after the order is completed at the facility/);

    // Workload: Ali has an open pickup (status 3 = waiting, not on the road).
    await set({ driverId: ali.id });
    let list = await service.agnetDrivers(ownerId);
    const of = (u) => list.drivers.find((d) => Number(d.id) === u.id);
    assert.deepStrictEqual([of(ali).activeJobs, of(ali).onTheRoad], [1, false]);
    assert.deepStrictEqual([of(sara).activeJobs, of(sara).onTheRoad], [0, false]);
    await set({ bookingStatusId: 4 });
    list = await service.agnetDrivers(ownerId);
    assert.strictEqual(of(ali).onTheRoad, true, 'out for pickup counts as on the road');

    // Items at the shop: pickup is over.
    await set({ bookingStatusId: 9 });
    await refused(() => assign(sara.id, 'pickup'), /pickup for this order is already done/);
    list = await service.agnetDrivers(ownerId);
    assert.strictEqual(of(ali).activeJobs, 0, 'a finished pickup is not an open job');

    // Ready to send: delivery can be given; "both" only sets delivery.
    await set({ bookingStatusId: 12 });
    const both = await assign(sara.id, 'both');
    assert.deepStrictEqual(both.assignedLegs, ['delivery']);
    const after = await booking.findByPk(row.id);
    assert.strictEqual(Number(after.deliveryDriverId), sara.id);
    assert.strictEqual(Number(after.driverId), ali.id, 'pickup record kept');
    await set({ bookingStatusId: 13 });
    list = await service.agnetDrivers(ownerId);
    assert.deepStrictEqual([of(sara).activeJobs, of(sara).onTheRoad], [1, true]);

    // A driver giving the pickup back: fine at the door, refused once they hold the items.
    const { reasons } = await service.listStaffUnassignReasons();
    const reasonId = reasons[0].id;
    const giveBack = () => service.unassignBookingStaff(
      { bookingId: row.id, assignmentType: 'pickup', reasonId }, ownerId, ali.id, { selfOnly: true });
    for (const s of [6, 7]) {
      await set({ bookingStatusId: s, driverId: ali.id });
      await refused(giveBack, /You have the customer's items/);
    }
    await set({ bookingStatusId: 5, driverId: ali.id });
    await giveBack();
    assert.strictEqual(Number((await booking.findByPk(row.id)).driverId), ownerId, 'back with the owner');

    // Closed orders cannot be handed out.
    for (const s of [16, 17, 19, 21]) {
      await set({ bookingStatusId: s });
      await refused(() => assign(ali.id, 'delivery'), /cannot be assigned/);
    }

    // Switched-off staff are not offered and cannot be picked.
    await set({ bookingStatusId: 3, driverId: ownerId });
    await users.update({ status: false }, { where: { id: sara.id } });
    list = await service.agnetDrivers(ownerId);
    assert.ok(!of(sara), 'switched-off staff not in the list');
    await refused(() => assign(sara.id), /not an active employee/);

    console.log('assignStaff e2e: all passed');
    ok = true;
  } finally {
    if (row && saved) await booking.update(saved, { where: { id: row.id } });
    if (row && since) {
      await bookingAssignmentEvent.destroy({ where: { bookingId: row.id, createdAt: { [Op.gte]: since } } });
      await bookingHistory.destroy({ where: { bookingId: row.id, createdAt: { [Op.gte]: since } } }).catch(() => {});
    }
    if (made.users.length) await users.destroy({ where: { id: made.users }, force: true });
    await sequelize.close().catch(() => {});
    process.exit(ok ? 0 : 1);
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
