'use strict';

/**
 * Idle drivers and the shop's / admin's control of a shift, on a real (local) database.
 * Makes its own people, orders and trips and removes them. No push leaves this test.
 */
require('dotenv').config();
const assert = require('assert');
const models = require('../models');
const svc = require('../services/shared/driverShiftService');
const { SYSTEM_ROLES } = require('../constants/systemRoles');

const { booking, driverTrip, driverShift, driverShiftChange, addressDb, users } = models;
const { Op } = models.Sequelize;
const MIN = 60 * 1000;
const ago = (m) => new Date(Math.floor((Date.now() - m * MIN) / 1000) * 1000);
const near = (a, b, by = 5) => Math.abs(a - b) <= by;

(async () => {
  if (process.env.NODE_ENV === 'production') throw new Error('Local databases only');
  const template = await booking.findOne({ where: { laundryShopId: { [Op.ne]: null } }, order: [['id', 'DESC']] });
  const owner = Number((await addressDb.findByPk(template.laundryShopId)).userId);
  const base = (await users.findByPk(owner)).get({ plain: true });
  const people = [];
  const orders = [];
  const person = async (name, more = {}) => {
    const u = await users.create({
      firstName: name, lastName: 'Shifttest', email: `shift-${name}-${Date.now()}@example.test`.toLowerCase(),
      userTypeId: base.userTypeId, classifiedAsId: 1, roleId: 6, employeeOff: owner, status: true, ...more,
    });
    people.push(u.id);
    return u.id;
  };
  const pushes = [];
  const sendNotification = async (id, title, body, data) => { pushes.push({ id, title, body, data }); };
  const mine = (id) => pushes.filter((p) => p.id === id);
  const sweep = async () => { await svc.sweepShifts({ sendNotification }); await new Promise((r) => setTimeout(r, 20)); };
  const shop = (id, action, more) => svc.controlShift(id, { action, ...more }, { role: 'shop', userId: owner, shopOwnerId: owner, sendNotification });
  const admin = (id, action, more) => svc.controlShift(id, { action, ...more }, { role: 'admin', userId: 1, sendNotification });
  const live = async (id) => (await svc.liveOf([id])).get(id);
  const refused = (p, text) => assert.rejects(p, (e) => { assert.match(e.message, text); return true; });
  const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  const order = async (more) => {
    const { id: _i, orderTrackId: _t, createdAt: _c, updatedAt: _u, deletedAt: _d, ...rest } = template.get({ plain: true });
    const b = await booking.create({ ...rest, driverId: null, deliveryDriverId: null, bookingStatusId: 3, collectionDate: day(0), deliveryDate: day(3), ...more });
    orders.push(b.id);
    return b.id;
  };
  try {
    const ali = await person('Ali');
    const sam = await person('Sam');
    const off = await person('Off', { status: false });
    const boss = await person('Boss', { roleId: SYSTEM_ROLES.LAUNDRY_SHOP_MANAGER });

    // ── Idle ──
    await svc.startShift(ali, owner);
    const shift = () => driverShift.findOne({ where: { driverId: ali }, order: [['id', 'DESC']] });
    const id = (await shift()).id;
    const set = (v) => driverShift.update(v, { where: { id } });
    await sweep();
    assert.strictEqual(mine(ali).length, 0, 'a shift that has just begun');
    await set({ startedAt: ago(31) });
    assert.strictEqual((await svc.getShift(ali)).shift.askStillWorking, true);
    await sweep(); await sweep();
    assert.strictEqual(mine(ali).length, 1, 'asked once');
    // The shop's owner and the manager who may change shifts hear about it, once, with the driver's name.
    for (const id of [owner, boss]) {
      assert.strictEqual(mine(id).length, 1);
      assert.strictEqual(mine(id)[0].title, 'Ali Shifttest has no jobs');
      assert.match(mine(id)[0].body, /^No jobs for 31 minutes/);
      assert.deepStrictEqual(mine(id)[0].data, { type: 'driver_idle', driverId: String(ali), driverName: 'Ali Shifttest' });
    }
    assert.strictEqual(mine(sam).length + mine(off).length, 0, 'not other drivers');
    assert.strictEqual((await shift()).endedAt, null, 'the shift goes on');
    // A job for today, for next week, and one long forgotten.
    await set({ idleAskedAt: null });
    const today = await order({ driverId: ali });
    assert.strictEqual((await live(ali)).idleSeconds, null, 'work to do');
    await sweep();
    assert.strictEqual(mine(ali).length, 1);
    await booking.update({ collectionDate: day(5) }, { where: { id: today } });
    assert.ok(near((await live(ali)).idleSeconds, 31 * 60), 'next week does not keep them busy');
    await booking.update({ collectionDate: day(-20) }, { where: { id: today } });
    assert.ok((await live(ali)).idleSeconds > 0, 'nor does an old one nobody closed');
    await booking.update({ driverId: null, bookingStatusId: 12, deliveryDriverId: ali, deliveryDate: day(0) }, { where: { id: today } });
    assert.strictEqual((await live(ali)).idleSeconds, null, 'a delivery for today');
    await booking.update({ deliveryDriverId: null }, { where: { id: today } });
    // "Still working": asked again an hour later, not before.
    await svc.stillWorking(ali);
    assert.strictEqual((await svc.getShift(ali)).shift.askStillWorking, false);
    await sweep();
    assert.strictEqual(mine(ali).length, 1);
    await set({ startedAt: ago(200), stillWorkingAt: ago(61), idleAskedAt: ago(62) });
    await sweep(); await sweep();
    assert.strictEqual(mine(ali).length, 2, 'asked again');
    // On a break nobody asks.
    await set({ stillWorkingAt: null, idleAskedAt: null });
    await svc.startBreak(ali);
    await sweep();
    assert.strictEqual(mine(ali).length, 2);
    await svc.endBreak(ali);

    // ── Ending with the last job ──
    await refused(svc.endShift(ali, 'last_job'), /no finished job/);
    await refused(svc.endShift(ali, 'yesterday'), /Choose when/);
    const trip = await driverTrip.create({ bookingId: today, driverId: ali, shopOwnerId: owner, leg: 'delivery', startedAt: ago(120), openKey: `${today}:delivery` });
    assert.strictEqual((await live(ali)).onJob, true);
    assert.strictEqual((await live(ali)).lastJob, null, 'a job runs');
    await refused(svc.endShift(ali, 'last_job'), /still on the way/);
    await trip.update({ endedAt: ago(90), openKey: null, outcome: 'completed' });
    await set({ breaks: null });
    const offer = (await svc.getShift(ali)).shift.lastJob;
    assert.ok(near(offer.paidSeconds, 110 * 60), offer.paidSeconds);
    await svc.startBreak(ali); // a break after the last job
    await svc.endShift(ali, 'last_job');
    const ended = await shift();
    assert.deepStrictEqual([ended.endedAt.getTime(), ended.endedBy, ended.openKey], [new Date(offer.at).getTime(), 'driver', null]);

    // ── The shop and the admin ──
    await refused(shop(sam, 'pause'), /not on a shift/);
    assert.deepStrictEqual(await shop(sam, 'end'), { changed: false });
    const twice = await Promise.all([shop(sam, 'start'), shop(sam, 'start')]);
    assert.strictEqual(twice.filter((r) => r.changed).length, 1, 'pressed twice: one change');
    assert.strictEqual((await live(sam)).startedBy, 'shop');
    assert.deepStrictEqual(await admin(sam, 'start'), { changed: false }, 'runs already');
    assert.strictEqual((await shop(sam, 'pause', { reason: 'Lunch' })).changed, true);
    assert.strictEqual((await shop(sam, 'pause')).changed, false);
    assert.ok((await live(sam)).onBreakSince);
    assert.strictEqual((await admin(sam, 'resume')).changed, true);
    assert.strictEqual((await live(sam)).onBreakSince, null);
    await admin(sam, 'pause');
    assert.strictEqual((await admin(sam, 'end')).changed, true, 'ended while on a break');
    const s2 = await driverShift.findOne({ where: { driverId: sam } });
    assert.strictEqual(s2.endedBy, 'admin');
    assert.ok(JSON.parse(s2.breaks).every((b) => b.endedAt));
    const log = (await svc.changesOf([s2.id])).get(s2.id);
    assert.deepStrictEqual(log.map((c) => `${c.role} ${c.action}`), ['shop start', 'shop pause', 'admin resume', 'admin pause', 'admin end']);
    assert.strictEqual(log[1].reason, 'Lunch');
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(mine(sam).length, 5, 'the driver is told each time, once');
    assert.match(mine(sam)[1].body, /Your shop paused your shift.*Reason: Lunch/);
    assert.match(mine(sam)[4].body, /The office ended your shift/);
    await refused(shop(owner, 'start'), /not paid by the hour/);
    await refused(shop(off, 'start'), /blocked/);
    await refused(admin(999999999, 'start'), /not found/);
    await refused(svc.controlShift(sam, { action: 'start' }, { role: 'shop', userId: 1, shopOwnerId: owner + 100000 }), /not found/);
    await refused(admin(sam, 'toString'), /Choose/);
    console.log('driverShiftControl: all tests passed');
  } finally {
    const shifts = await driverShift.findAll({ where: { driverId: people }, attributes: ['id'], raw: true });
    await driverShiftChange.destroy({ where: { shiftId: shifts.map((s) => s.id) } });
    await driverShift.destroy({ where: { driverId: people } });
    await driverTrip.destroy({ where: { driverId: people } });
    await booking.destroy({ where: { id: orders }, force: true });
    await users.destroy({ where: { id: people }, force: true });
  }
  process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
