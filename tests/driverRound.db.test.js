'use strict';

/**
 * A round on a real (local) database: planning, setting off, finishing, cancelling,
 * reassigning. Firebase and pushes are stand-ins. Makes its own orders and removes them.
 * Run: npm run test:driver-round-db
 */

const assert = require('assert');
const path = require('path');
const moment = require('moment-timezone');

const root = path.join(__dirname, '..');
const stub = (rel, exports) => {
  const file = require.resolve(path.join(root, rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
const store = {};
const get = (p) => p.split('/').reduce((o, k) => (o == null ? null : o[k] ?? null), store);
const put = (p, v) => {
  const keys = p.split('/');
  const last = keys.pop();
  let o = store;
  for (const k of keys) o = o[k] ??= {};
  if (v === null) delete o[last]; else o[last] = v;
};
const refAt = (p) => ({
  child: (c) => refAt(`${p}/${c}`),
  async once() { const v = get(p); return { val: () => v, exists: () => v !== null }; },
  async set(v) { put(p, v); },
  async update(v) { Object.keys(v).forEach((k) => put(`${p}/${k}`, v[k])); },
});
stub('utils/firebaseProjects', { readyProjects: () => [{ projectId: 'p' }], getProject: () => ({}) });
stub('utils/rtdbAccess', { withTimeout: (p) => p, guarded: async (_id, _what, fn) => fn({ ref: refAt }) });
stub('utils/liveTrackingBridge', { ensureBridge: () => ({ active: false }), stopBridge: () => false });
const pushes = [];
stub('utils/notification', { sendNotification: async (userId, title, body, data) => { pushes.push({ title, body, id: Number(data.bookingId) }); } });

const models = require('../models');
const round = require('../services/shared/driverRoundService');
const { syncLiveTrackingForBookingStatus: sync } = require('../utils/liveTrackingRtdb');
const { booking, driverRoundStop, addressDb, users } = models;
const wait = (ms = 400) => new Promise((r) => setTimeout(r, ms));

(async () => {
  if (process.env.NODE_ENV === 'production') throw new Error('Local databases only');
  round.watchBookings();
  const template = await booking.findOne({
    where: { laundryShopId: { [models.Sequelize.Op.ne]: null }, pickupAddresId: { [models.Sequelize.Op.ne]: null }, zoneId: { [models.Sequelize.Op.ne]: null } },
    order: [['id', 'DESC']],
  });
  const shop = await addressDb.findByPk(template.laundryShopId);
  const owner = Number(shop.userId);
  const actor = { userId: owner, shopOwnerId: owner };
  const otherDriver = (await users.findOne({ where: { id: { [models.Sequelize.Op.ne]: owner } } })).id;
  const today = moment.tz('Europe/London').format('YYYY-MM-DD');
  await driverRoundStop.destroy({ where: { driverId: owner } });
  const ids = [];
  const make = async (from, to, extra = {}) => {
    const { id: _id, orderTrackId: _track, createdAt: _c, updatedAt: _u, ...rest } = template.get({ plain: true });
    const b = await booking.create({
      ...rest, deliveryDriverId: null,
      customerId: template.customerId, laundryShopId: template.laundryShopId, zoneId: template.zoneId,
      pickupAddresId: template.pickupAddresId, dropOffAddressId: template.dropOffAddressId || template.pickupAddresId,
      driverId: owner, bookingStatusId: 3, collectionDate: today, collectionTimeFrom: from, collectionTimeTo: to,
      deliveryDate: today, deliveryTimeFrom: from, deliveryTimeTo: to, paymentType: 'cash', operationalTimeZone: 'Europe/London',
      ...extra,
    });
    ids.push(b.id);
    return b.id;
  };
  const list = (r) => r.stops.map((s) => `${ids.indexOf(s.bookingId) + 1}:${s.state}:${s.stopsBefore}`).join(' ');
  const setStatus = async (id, status) => {
    await booking.update({ bookingStatusId: status }, { where: { id } });
    await sync(id, status, {});
    await wait();
  };
  const status = async (id) => (await booking.findByPk(id)).bookingStatusId;
  try {
    const a = await make('10:00', '12:00');
    const b = await make('12:00', '14:00');
    const c = await make('14:00', '16:00', { bookingStatusId: 12, deliveryDriverId: null });
    const d = await make('16:00', '18:00');

    let r = await round.getRound(actor);
    const offered = r.available.map((s) => s.bookingId).filter((id) => ids.includes(id));
    assert.deepStrictEqual(offered, [a, b, c, d], "today's jobs by time, shop-held delivery too");
    assert.strictEqual(r.available.find((s) => s.bookingId === c).leg, 'delivery');
    assert.deepStrictEqual(r.stops, []);
    assert.deepStrictEqual(await round.viewForBooking(a), { state: 'scheduled' });

    // Start the round in the driver's own order.
    r = await round.saveRound(actor, [b, a, c, d]);
    assert.strictEqual(list(r), '2:next:0 1:waiting:1 3:waiting:2 4:waiting:3');
    assert.strictEqual(await status(a), 3, 'planning does not touch the order (or charge the card)');
    await wait(50);
    assert.deepStrictEqual(pushes.map((p) => p.id), [a, c, d], 'the first gets no push yet');
    assert.match(pushes[2].body, /3 stops before you\. Expected \d\d:\d\d to \d\d:\d\d\./);
    assert.match(pushes[1].body, /^Your laundry is on its way: 2 stops/);
    assert.deepStrictEqual(r.drivesNeeded.map((x) => [x.fromBookingId, x.toBookingId]), [[b, a], [a, c], [c, d]]);

    r = await round.saveDriveTimes(actor, r.drivesNeeded.map((x) => ({ ...x, seconds: 420 })));
    assert.deepStrictEqual(r.drivesNeeded, []);

    // Sets off to the first.
    pushes.length = 0;
    await setStatus(b, 4);
    r = await round.getRound(actor);
    assert.strictEqual(list(r), '2:live:0 1:waiting:1 3:waiting:2 4:waiting:3');
    assert.strictEqual(r.currentBookingId, b);
    assert.deepStrictEqual(get(`liveTracking/${b}/meta/queue`).state, 'live');
    assert.deepStrictEqual(pushes, [], '"Driver on the way" is sent by the tap itself');

    // Taps the next one too early: told how many come first, and sees no van.
    const usual = { title: 'x', body: 'y' };
    await setStatus(a, 4);
    const told = await round.settingOffMessage(a, usual);
    assert.match(told.body, /^We are coming to collect your laundry: 1 stop before you/);
    assert.strictEqual(get(`liveTracking/${a}/meta/queue`).stopsBefore, 1);
    assert.deepStrictEqual(await round.settingOffMessage(b, usual), usual);
    put(`liveTracking/${a}/location`, { lat: 1, lng: 1, updatedAt: Date.now() });
    r = await round.saveRound(actor, [b, c, a, d]);
    assert.strictEqual(list(r), '2:live:0 3:waiting:1 1:waiting:2 4:waiting:3');
    assert.strictEqual(get(`liveTracking/${a}/location`), null, 'an old position is taken away while waiting');
    assert.strictEqual(get(`liveTracking/${a}/meta/queue`).stopsBefore, 2);
    r = await round.saveRound(actor, [b, a, c, d]);
    assert.deepStrictEqual(pushes, [], 'changing the order sends nothing again');

    // At the first address, then done: the second is next and is told once.
    await setStatus(b, 5);
    assert.strictEqual(list(await round.getRound(actor)), '2:arrived:0 1:waiting:1 3:waiting:2 4:waiting:3');
    await setStatus(b, 7);
    r = await round.getRound(actor);
    assert.strictEqual(list(r), '1:live:0 3:waiting:1 4:waiting:2');
    assert.deepStrictEqual(pushes.map((p) => [p.title, p.id]), [["You're next", a]]);
    assert.strictEqual(get(`liveTracking/${a}/meta/queue`).state, 'live');

    // The customer of the third cancels; the fourth moves up by itself.
    await booking.update({ bookingStatusId: 19 }, { where: { id: c } });
    await wait();
    assert.strictEqual((await round.viewForBooking(d)).stopsBefore, 1);
    assert.strictEqual(await round.viewForBooking(c), null);

    // The trip is given to another driver.
    await booking.update({ driverId: otherDriver }, { where: { id: a } });
    await wait();
    r = await round.getRound(actor);
    assert.strictEqual(list(r), '4:next:0');
    assert.strictEqual((await round.viewForBooking(a)).state, 'live', "it is in the new driver's round");

    // Inside a transaction: only once it is committed.
    const t = await models.sequelize.transaction();
    await booking.update({ bookingStatusId: 4 }, { where: { id: d }, transaction: t });
    await wait();
    assert.strictEqual((await round.viewForBooking(d)).state, 'next');
    await t.commit();
    await wait();
    assert.strictEqual((await round.viewForBooking(d)).state, 'live');

    // Bad lists.
    await assert.rejects(round.saveRound(actor, [d, d]), /twice/);
    await assert.rejects(round.saveRound(actor, [b]), /no longer be in your round/);
    await assert.rejects(round.saveRound(actor, 'x'), /list of order ids/);
    r = await round.saveRound(actor, []);
    assert.strictEqual(list(r), '4:live:0', 'a started trip cannot be left out');

    await round.sweep();

    // Set off to before this server knew about rounds: the driver's app finds it in the round.
    const e = await make('10:00', '12:00', { bookingStatusId: 4 });
    const old = await make('10:00', '12:00', { bookingStatusId: 4 });
    const noted = (bookingId) => models.bookingHistory.create({ bookingId, bookingStatusId: 4, date: today, time: '09:00' });
    await noted(e);
    const longAgo = await noted(old);
    await models.sequelize.query('UPDATE bookingHistories SET createdAt = NOW() - INTERVAL 3 DAY WHERE id = ?', { replacements: [longAgo.id] });
    pushes.length = 0;
    r = await round.getRound(actor);
    assert.strictEqual(list(r), '4:live:0 5:waiting:1', 'the recent one only');
    assert.strictEqual(await round.currentStopOf(owner), d);
    await round.getRound(actor);
    assert.deepStrictEqual(pushes, []);

    console.log('driverRound.db: OK');
  } finally {
    await driverRoundStop.destroy({ where: { bookingId: ids } });
    await models.bookingHistory.destroy({ where: { bookingId: ids }, force: true });
    await booking.destroy({ where: { id: ids }, force: true });
    await models.sequelize.close();
  }
  process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
