'use strict';

/**
 * Drivers' hours on a real (local) database: every way a trip can go, forgotten trips, a restart,
 * corrections, and who may see what. Makes its own orders and people and removes them.
 * Run: npm run test:driver-hours-db
 */
const assert = require('assert');
const moment = require('moment-timezone');
const models = require('../models');
const hours = require('../services/shared/driverHoursService');

const { booking, bookingHistory, bookingAttempt, driverTrip, driverTripChange, addressDb, users } = models;
const { Op } = models.Sequelize;
const wait = (ms = 150) => new Promise((r) => setTimeout(r, ms));
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

(async () => {
  if (process.env.NODE_ENV === 'production') throw new Error('Local databases only');
  hours.watchBookings();
  const template = await booking.findOne({
    where: { laundryShopId: { [Op.ne]: null }, pickupAddresId: { [Op.ne]: null }, zoneId: { [Op.ne]: null } }, order: [['id', 'DESC']],
  });
  const owner = Number((await addressDb.findByPk(template.laundryShopId)).userId);
  const base = (await users.findByPk(owner)).get({ plain: true });
  const people = [];
  const person = async (name) => {
    const u = await users.create({
      firstName: name, lastName: 'Hourstest', email: `hours-${name}-${Date.now()}@example.test`.toLowerCase(),
      userTypeId: base.userTypeId, classifiedAsId: 1, employeeOff: owner, status: true,
    });
    people.push(u.id);
    return u.id;
  };
  const ali = await person('Ali');
  const sam = await person('Sam');
  const ids = [];
  const make = async (extra = {}) => {
    const { id: _id, orderTrackId: _t, createdAt: _c, updatedAt: _u, deletedAt: _d, ...rest } = template.get({ plain: true });
    const b = await booking.create({
      ...rest, driverId: ali, deliveryDriverId: null, bookingStatusId: 3,
      pickupCompletedByUserId: null, deliveryCompletedByUserId: null, operationalTimeZone: 'Europe/London', ...extra,
    });
    ids.push(b.id);
    await wait(30);
    return b.id;
  };
  const set = async (id, change) => {
    await booking.update(typeof change === 'number' ? { bookingStatusId: change } : change, { where: { id } });
    await wait();
  };
  const trips = (id) => driverTrip.findAll({ where: { bookingId: id }, order: [['id', 'ASC']], raw: true });
  const brief = async (id) => (await trips(id)).map((t) => `${t.driverId === ali ? 'ali' : t.driverId === sam ? 'sam' : 'owner'}:${t.leg}:${t.outcome}${t.openKey ? ':open' : ''}`);
  /** Moves a trip and the order's history into the past. */
  const age = (id, change) => driverTrip.update(change, { where: { bookingId: id } });
  const ago = (ms) => new Date(Math.floor((Date.now() - ms) / 1000) * 1000);

  try {
    // Collected and brought to the shop, then delivered by somebody else.
    const a = await make();
    assert.deepStrictEqual(await brief(a), [], 'assigning is not driving');
    for (const s of [4, 5, 7]) await set(a, s);
    let [t] = await trips(a);
    assert.ok(t.startedAt && t.arrivedAt && t.customerDoneAt && !t.endedAt);
    await set(a, 8);
    for (const s of [9, 10, 11, 12]) await set(a, s);
    await set(a, { bookingStatusId: 13, deliveryDriverId: sam });
    for (const s of [14, 16, 17]) await set(a, s);
    assert.deepStrictEqual(await brief(a), ['ali:pickup:completed', 'sam:delivery:completed']);
    [t] = await trips(a);
    assert.strictEqual(t.shopOwnerId, owner);

    // Shop-held delivery is the owner's; failed at the door; tried again by Sam.
    const b = await make({ bookingStatusId: 12 });
    await set(b, 13);
    await set(b, 14);
    await bookingAttempt.create({ bookingId: b, attemptType: 'delivery', status: 'failed', feeCurrency: 'GBP', arrivedAt: new Date(), failedAt: new Date(), driverId: owner });
    await set(b, 15);
    await set(b, 12);
    await set(b, { bookingStatusId: 13, deliveryDriverId: sam });
    await set(b, 17);
    assert.deepStrictEqual(await brief(b), ['owner:delivery:failed', 'sam:delivery:completed']);

    // No answer at a pickup: back to waiting, or cancelled for good; both are failed trips.
    const c = await make();
    await set(c, 4);
    await set(c, 5);
    await bookingAttempt.create({ bookingId: c, attemptType: 'pickup', status: 'failed', feeCurrency: 'GBP', arrivedAt: new Date(), failedAt: new Date(), driverId: ali });
    await set(c, 3);
    await wait(1100);
    await set(c, 4);
    await set(c, 19);
    assert.deepStrictEqual(await brief(c), ['ali:pickup:failed', 'ali:pickup:cancelled'], 'an old failed attempt does not colour the next trip');

    // Handed over on the road; reassigning before setting off is no trip.
    const d = await make();
    await set(d, { driverId: sam });
    await set(d, { driverId: ali });
    assert.deepStrictEqual(await brief(d), []);
    await set(d, 4);
    await set(d, { driverId: sam });
    await set(d, 7);
    await set(d, 8);
    assert.deepStrictEqual(await brief(d), ['ali:pickup:reassigned', 'sam:pickup:completed']);

    // Button pressed twice, two changes in the same moment, an unrelated save.
    const e = await make();
    await Promise.all([1, 2, 3].map(() => booking.update({ bookingStatusId: 4 }, { where: { id: e } })));
    await booking.update({ orderAmount: 12 }, { where: { id: e } });
    await wait(300);
    assert.deepStrictEqual(await brief(e), ['ali:pickup:null:open']);
    for (const st of [5, 7, 8]) await booking.update({ bookingStatusId: st }, { where: { id: e } });
    await wait(300);
    assert.deepStrictEqual(await brief(e), ['ali:pickup:completed']);
    hours.noteBooking(e, { statusId: 7, at: Date.now() }); // arrives late
    await wait();
    assert.deepStrictEqual(await brief(e), ['ali:pickup:completed']);

    // A transaction that is rolled back leaves no trip.
    const f = await make();
    await models.sequelize.transaction(async (transaction) => {
      await booking.update({ bookingStatusId: 4 }, { where: { id: f }, transaction });
      throw new Error('undo');
    }).catch(() => {});
    await wait();
    assert.deepStrictEqual(await brief(f), []);
    // An admin marks it as brought to the shop: seen, not counted.
    await set(f, 8);
    [t] = await trips(f);
    assert.strictEqual(t.startedAt, null);

    // The server was down when the driver set off and came back: the sweep reads the history.
    const g = await make();
    await models.sequelize.query('UPDATE bookings SET bookingStatusId = 5, updatedAt = NOW() WHERE id = ?', { replacements: [g] });
    const past = (statusId, ms) => bookingHistory.create({ bookingId: g, bookingStatusId: statusId, date: '2026-12-01', time: '10:00:00', createdAt: ago(ms) });
    await past(4, 50 * MIN);
    await past(5, 30 * MIN);
    await hours.sweep();
    [t] = await trips(g);
    assert.strictEqual(Math.round((Date.now() - t.startedAt) / MIN), 50);
    assert.strictEqual(Math.round((Date.now() - t.arrivedAt) / MIN), 30);
    await models.sequelize.query('UPDATE bookings SET bookingStatusId = 8 WHERE id = ?', { replacements: [g] });
    await past(8, 10 * MIN);
    await hours.sweep();
    await hours.sweep();
    [t] = await trips(g);
    assert.strictEqual(Math.round((t.endedAt - t.startedAt) / MIN), 40);
    assert.strictEqual((await trips(g)).length, 1);

    // Nobody ever closed it: given up after a day, not started again, finished late.
    const k = await make();
    await set(k, 4);
    await bookingHistory.create({ bookingId: k, bookingStatusId: 4, date: '2026-12-01', time: '10:00:00', createdAt: ago(25 * HOUR) });
    await age(k, { startedAt: ago(25 * HOUR), arrivedAt: ago(24.5 * HOUR) });
    await hours.sweep();
    await hours.sweep();
    assert.deepStrictEqual(await brief(k), ['ali:pickup:not_finished']);
    await set(k, 8);
    assert.deepStrictEqual(await brief(k), ['ali:pickup:completed']);

    // The order is deleted on the way.
    const m = await make();
    await set(m, 4);
    await booking.destroy({ where: { id: m } });
    await hours.sweep();
    assert.deepStrictEqual(await brief(m), ['ali:pickup:cancelled']);

    // ── Reading: Ali's day (put on the 9th and 10th, past midnight, overlapping) ──
    await driverTrip.destroy({ where: { bookingId: ids } });
    const put = (bookingId, start, end, extra = {}) => driverTrip.create({
      driverId: ali, bookingId, leg: 'pickup', shopOwnerId: owner, shopAddressId: template.laundryShopId, zoneId: template.zoneId,
      startedAt: new Date(`2026-11-${start}:00Z`), endedAt: new Date(`2026-11-${end}:00Z`), outcome: 'completed', ...extra,
    });
    await put(a, '10T09:00', '10T10:00');
    await put(b, '10T09:30', '10T10:30', { leg: 'delivery' });
    await put(c, '09T23:30', '10T00:30');
    const forgot = await put(d, '10T14:00', '10T19:00');
    await put(e, '10T09:00', '10T09:45', { shopOwnerId: owner + 1000000 });
    await put(f, '10T11:00', '10T11:10', { driverId: sam });
    const q = { from: '2026-11-10', to: '2026-11-10' };
    let r = await hours.getDriverHours(ali, q);
    assert.strictEqual(r.totals.workedSeconds, 2 * 3600);
    assert.strictEqual(r.totals.unconfirmedSeconds, 5 * 3600);
    assert.strictEqual(r.totals.toCheck, 1);
    assert.strictEqual(r.totals.trips, 4, 'the trip from the night before belongs to the 9th');
    assert.ok(r.days[0].trips.every((x) => x.bookingId && x.orderTrackId !== undefined));
    r = await hours.getDriverHours(ali, q, { shopOwnerId: owner });
    assert.strictEqual(r.totals.trips, 3, "another shop's work is not this shop's to see");
    // Two days are the same as day by day.
    const two = await hours.getDriverHours(ali, { from: '2026-11-09', to: '2026-11-10' });
    assert.strictEqual(two.totals.workedSeconds, 2.5 * 3600);

    // Correcting it.
    const fix = { startedAt: '2026-11-10T14:00:00Z', endedAt: '2026-11-10T14:45:00Z', reason: 'Forgot to finish' };
    await assert.rejects(hours.correctTrip(sam, forgot.id, fix, 1), /not found/);
    await assert.rejects(hours.correctTrip(ali, forgot.id, { ...fix, reason: '' }, 1), /why/);
    await hours.correctTrip(ali, forgot.id, fix, 1);
    r = await hours.getDriverHours(ali, q);
    assert.deepStrictEqual([r.totals.workedSeconds, r.totals.unconfirmedSeconds, r.totals.toCheck], [2 * 3600 + 45 * 60, 0, 0]);
    const [log] = await driverTripChange.findAll({ where: { tripId: forgot.id }, raw: true });
    assert.strictEqual(new Date(log.beforeEndedAt).toISOString(), '2026-11-10T19:00:00.000Z');

    // An admin ends a trip that is still open; the driver's late tap changes nothing.
    const n = await make();
    await set(n, 4);
    [t] = await trips(n);
    await age(n, { startedAt: ago(3 * HOUR) });
    await hours.correctTrip(ali, t.id, { startedAt: ago(3 * HOUR).toISOString(), endedAt: ago(2 * HOUR).toISOString(), reason: 'Phone was off' }, 1);
    await hours.sweep();
    await set(n, 8);
    const after = await trips(n);
    assert.strictEqual(after.length, 1, JSON.stringify(after));
    assert.strictEqual(Math.round((after[0].endedAt - after[0].startedAt) / HOUR), 1);

    // The shop's list and the admin's report say the same.
    const team = await hours.getShopHours(owner, q);
    const find = (id) => team.drivers.find((x) => x.driverId === id);
    assert.strictEqual(find(sam).totals.workedSeconds, 600);
    assert.ok(find(ali).totals.workedSeconds > find(sam).totals.workedSeconds);
    assert.strictEqual(team.totals.workedSeconds, team.drivers.reduce((x, y) => x + y.totals.workedSeconds, 0));
    const report = await hours.getHoursReport({ period: 'custom', startDate: q.from, endDate: q.to, search: 'hourstest' });
    assert.deepStrictEqual(report.data.map((x) => [x.driverId, x.workedSeconds]), [[ali, 2 * 3600 + 45 * 60], [sam, 600]]);
    assert.strictEqual((await hours.getHoursReport({ period: 'custom', startDate: q.from, endDate: q.to, zoneId: 999999 })).total, 0);
    for (const period of ['today', 'this_week', 'this_month', 'all', 'custom']) await hours.getHoursReport({ period });

    // Work still to do, whoever the shop named, and the jobs given and taken back.
    const openOf = async (id) => (await hours.getShopHours(owner, q)).drivers.find((x) => x.driverId === id).openJobs;
    const [aliBefore, samBefore, ownerBefore] = [await openOf(ali), await openOf(sam), (await hours.getDriverHours(owner, q)).openJobs];
    const waiting = await make();
    const ready = await make({ bookingStatusId: 12, deliveryDriverId: sam });
    await make({ bookingStatusId: 12 }); // nobody named: the owner's
    await make({ bookingStatusId: 9, deliveryDriverId: sam }); // in the shop: nothing to drive yet
    assert.deepStrictEqual(await openOf(ali), { ...aliBefore, pickups: aliBefore.pickups + 1 });
    assert.deepStrictEqual(await openOf(sam), { ...samBefore, deliveries: samBefore.deliveries + 1 });
    assert.deepStrictEqual((await hours.getDriverHours(owner, q)).openJobs, { ...ownerBefore, deliveries: ownerBefore.deliveries + 1 });
    await set(ready, 17);
    assert.deepStrictEqual(await openOf(sam), samBefore, 'delivered is done');

    const event = (more) => models.bookingAssignmentEvent.create({ bookingId: waiting, assignmentType: 'pickup', source: 'manual', actedByUserId: owner, ...more });
    await event({ action: 'assign', toUserId: ali });
    await event({ action: 'reassign', fromUserId: ali, toUserId: sam });
    await event({ action: 'unassign', fromUserId: sam, reasonText: 'Van broke down' });
    await event({ action: 'complete', toUserId: ali });
    const today = moment.tz('Europe/London').format('YYYY-MM-DD');
    const given = async (id, range) => (await hours.getDriverHours(id, range, { shopOwnerId: owner })).assignments.map((x) => [x.given, x.leg, x.otherName, x.reasonText]);
    assert.deepStrictEqual(await given(ali, { from: today, to: today }), [[false, 'pickup', 'Sam Hourstest', null], [true, 'pickup', null, null]]);
    assert.deepStrictEqual(await given(sam, { from: today, to: today }), [[false, 'pickup', null, 'Van broke down'], [true, 'pickup', 'Ali Hourstest', null]]);
    assert.deepStrictEqual(await given(ali, q), [], 'another period');

    // Bad questions.
    await assert.rejects(hours.getDriverHours('abc', q), /Invalid/);
    await assert.rejects(hours.getDriverHours(987654321, q), /not found/);
    for (const bad of [{ from: '10/11/2026' }, { from: '2026-02-31' }, { from: '2026-11-10', to: '2026-11-09' }, { from: '2024-01-01', to: '2026-01-01' }, { from: ['2026-11-10'], to: "1' OR 1=1" }]) {
      await assert.rejects(hours.getDriverHours(ali, bad), (err) => err.statusCode === 400);
    }
    assert.strictEqual((await hours.getDriverHours(ali, {})).from, moment.tz('Europe/London').format('YYYY-MM-DD'));
    console.log('driverHours (database): all tests passed');
  } finally {
    const mine = await driverTrip.findAll({ where: { bookingId: ids }, attributes: ['id'] });
    await driverTripChange.destroy({ where: { tripId: mine.map((x) => x.id) } });
    await driverTrip.destroy({ where: { bookingId: ids } });
    await models.bookingAssignmentEvent.destroy({ where: { bookingId: ids } });
    await bookingAttempt.destroy({ where: { bookingId: ids } });
    await bookingHistory.destroy({ where: { bookingId: ids } });
    await booking.destroy({ where: { id: ids }, force: true });
    await users.destroy({ where: { id: people }, force: true });
  }
})().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
