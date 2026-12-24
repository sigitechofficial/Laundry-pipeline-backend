'use strict';

/**
 * Four trips in one slot on a real (local) database: who may watch the van (runtime setting
 * driverRoundVanStops), the server copying the driver's position to them, the pushes, and an
 * order left "on the way" for days not coming back into the round. Firebase and pushes are
 * stand-ins. Makes its own orders and removes them.
 * Run: node tests/driverRoundVan.db.test.js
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
const listeners = new Map();
const get = (p) => p.split('/').reduce((o, k) => (o == null ? null : o[k] ?? null), store);
const put = (p, v) => {
  const keys = p.split('/');
  const last = keys.pop();
  let o = store;
  for (const k of keys) o = o[k] ??= {};
  if (v === null || v === undefined) delete o[last]; else o[last] = v;
  // Value listeners on this path and on the paths under it.
  for (const [lp, cbs] of listeners) {
    if (lp === p || lp.startsWith(`${p}/`)) cbs.forEach((cb) => cb({ val: () => get(lp) }));
  }
};
const refAt = (p) => ({
  child: (c) => refAt(`${p}/${c}`),
  async once() { const v = get(p); return { val: () => v, exists: () => v !== null }; },
  async set(v) { put(p, v); },
  async update(v) { Object.keys(v).forEach((k) => put(`${p}/${k}`, v[k])); },
  on(event, cb) {
    if (!listeners.has(p)) listeners.set(p, []);
    listeners.get(p).push(cb);
    cb({ val: () => get(p) });
  },
  off(event, cb) { listeners.set(p, (listeners.get(p) || []).filter((x) => x !== cb)); },
});
const fakeDb = { ref: refAt };
stub('utils/firebaseProjects', { readyProjects: () => [{ projectId: 'p' }], getProject: () => ({}), databaseFor: () => fakeDb });
stub('utils/rtdbAccess', { withTimeout: (p) => p, guarded: async (_id, _what, fn) => fn(fakeDb) });
stub('utils/liveTrackingBridge', { ensureBridge: () => ({ active: false }), stopBridge: () => false });
const pushes = [];
stub('utils/notification', { sendNotification: async (userId, title, body, data) => { pushes.push({ title, body, id: Number(data.bookingId) }); } });

const models = require('../models');
const settings = require('../services/Admin/runtimeSettingsService');
const round = require('../services/shared/driverRoundService');
const mirror = require('../utils/liveTrackingRoundMirror');
const { syncLiveTrackingForBookingStatus: sync } = require('../utils/liveTrackingRtdb');
const { booking, driverRoundStop, addressDb, users, bookingHistory } = models;
const wait = (ms = 400) => new Promise((r) => setTimeout(r, ms));

let vanStops = 2;
let roundsOn = true;
const realInteger = settings.getInteger;
const realBoolean = settings.getBoolean;
settings.getInteger = async (key) => (key === 'driverRoundVanStops' ? vanStops : realInteger(key));
settings.getBoolean = async (key) => (key === 'driverRoundEnabled' ? roundsOn : realBoolean(key));

(async () => {
  if (process.env.NODE_ENV === 'production') throw new Error('Local databases only');
  console.log = () => {};
  round.watchBookings();
  const template = await booking.findOne({
    where: { laundryShopId: { [models.Sequelize.Op.ne]: null }, pickupAddresId: { [models.Sequelize.Op.ne]: null }, zoneId: { [models.Sequelize.Op.ne]: null } },
    order: [['id', 'DESC']],
  });
  const shop = await addressDb.findByPk(template.laundryShopId);
  const owner = Number(shop.userId);
  const actor = { userId: owner, shopOwnerId: owner };
  const today = moment.tz('Europe/London').format('YYYY-MM-DD');
  await driverRoundStop.destroy({ where: { driverId: owner } });
  const ids = [];
  const make = async (extra = {}) => {
    const { id: _id, orderTrackId: _track, createdAt: _c, updatedAt: _u, ...rest } = template.get({ plain: true });
    const b = await booking.create({
      ...rest, deliveryDriverId: null,
      customerId: template.customerId, laundryShopId: template.laundryShopId, zoneId: template.zoneId,
      pickupAddresId: template.pickupAddresId, dropOffAddressId: template.dropOffAddressId || template.pickupAddresId,
      driverId: owner, bookingStatusId: 3, collectionDate: today, collectionTimeFrom: '10:00', collectionTimeTo: '12:00',
      deliveryDate: today, deliveryTimeFrom: '10:00', deliveryTimeTo: '12:00', paymentType: 'cash', operationalTimeZone: 'Europe/London',
      ...extra,
    });
    ids.push(b.id);
    return b.id;
  };
  const name = (id) => 'ABCDEFG'[ids.indexOf(id)];
  const list = (r) => r.stops.map((s) => `${name(s.bookingId)}:${s.state}:${s.stopsBefore}`).join(' ');
  const queue = (id) => get(`liveTracking/${id}/meta/queue`);
  const loc = (id) => get(`liveTracking/${id}/location`);
  const usual = { title: 'Driver On The Way', body: 'Your driver is on the way to the pickup location' };
  // What the driver's "I'm on the way" does (controllers/Agent/agents.js): status, history, push text, live map.
  const setOff = async (id) => {
    await booking.update({ bookingStatusId: 4 }, { where: { id } });
    await bookingHistory.create({ bookingId: id, bookingStatusId: 4, date: today, time: '10:00' });
    const message = await round.settingOffMessage(id, usual);
    await sync(id, 4, {});
    await wait();
    return message;
  };
  const setStatus = async (id, status) => {
    await booking.update({ bookingStatusId: status }, { where: { id } });
    await sync(id, status, {});
    await wait();
  };
  const tick = () => new Promise((r) => setImmediate(r));

  try {
    const a = await make();
    const b = await make();
    const c = await make();
    const d = await make();

    // ── Four orders in one slot, the driver taps "on the way" on each ──
    assert.deepStrictEqual(await setOff(a), usual, 'the first: the usual "Driver on the way"');
    const toB = await setOff(b);
    assert.strictEqual(toB.title, 'Your driver is nearly with you', 'the second may watch the van and is told so');
    assert.match(toB.body, /1 stop before you\. You can follow your driver live in the app\./);
    const toC = await setOff(c);
    assert.match(toC.body, /^We are coming to collect your laundry: 2 stops before you\./, 'the third: count and window only');
    assert.doesNotMatch(toC.body, /follow/);
    await setOff(d);

    let r = await round.getRound(actor);
    assert.strictEqual(list(r), 'A:live:0 B:waiting:1 C:waiting:2 D:waiting:3');
    assert.strictEqual(r.currentBookingId, a, 'the driver app still shares under the current stop only');
    assert.strictEqual(queue(a).seesDriver, true);
    assert.strictEqual(queue(b).seesDriver, true);
    assert.strictEqual(queue(c).seesDriver, false);
    assert.strictEqual(queue(d).seesDriver, false);
    assert.ok(queue(b).window, 'B gets a time window, not the live ETA');

    // The driver app writes under A: B gets the van (marked), C and D get nothing, nobody gets A's road.
    put(`liveTracking/${a}/route`, { encodedPolyline: 'abc', etaSeconds: 600, updatedAt: Date.now() });
    put(`liveTracking/${a}/location`, { lat: 51.5, lng: -0.12, updatedAt: Date.now() });
    await tick();
    assert.strictEqual(loc(b).lat, 51.5);
    assert.strictEqual(loc(b).via, a);
    assert.strictEqual(get(`liveTracking/${b}/route`), null, "never A's road");
    assert.strictEqual(loc(c), null);
    assert.strictEqual(loc(d), null);

    // Pushes so far: none from the round (the taps sent their own).
    await wait(50);
    assert.deepStrictEqual(pushes, []);

    // A gets collected: B is live ("You're next"), C may now watch ("nearly with you"), D still waits.
    await setStatus(a, 5);
    // At A's door: B keeps the van where it stands (no vanishing at every stop), told why.
    r = await round.getRound(actor);
    assert.strictEqual(list(r), 'A:arrived:0 B:waiting:1 C:waiting:2 D:waiting:3');
    assert.strictEqual(queue(b).seesDriver, true);
    assert.strictEqual(queue(b).driverAtStop, true);
    assert.strictEqual(loc(b).lat, 51.5, 'last position kept');
    assert.strictEqual(queue(c).seesDriver, false);
    await setStatus(a, 7);
    r = await round.getRound(actor);
    assert.strictEqual(list(r), 'B:live:0 C:waiting:1 D:waiting:2');
    await wait(50);
    assert.deepStrictEqual(pushes.map((p) => [p.title, name(p.id)]), [["You're next", 'B'], ['Your driver is nearly with you', 'C']]);
    assert.strictEqual(queue(c).seesDriver, true);
    assert.strictEqual(queue(d).seesDriver, false);
    put(`liveTracking/${b}/location`, { lat: 51.6, lng: -0.13, updatedAt: Date.now() + 1000 });
    await tick();
    assert.strictEqual(loc(c).via, b);
    assert.strictEqual(loc(d), null);

    // Nothing is said twice when the round is looked at again.
    pushes.length = 0;
    await round.sweep();
    await round.getRound(actor);
    await wait(50);
    assert.deepStrictEqual(pushes, []);

    // The admin lowers the setting to 1: C loses the van at the next look (the sweep runs every minute).
    vanStops = 1;
    await round.sweep();
    assert.strictEqual(queue(c).seesDriver, false);
    assert.strictEqual(loc(c), null, 'position taken away');
    put(`liveTracking/${b}/location`, { lat: 51.7, lng: -0.14, updatedAt: Date.now() + 2000 });
    await tick();
    assert.strictEqual(loc(c), null, 'and no new copies');
    // And raises it to 3: C and D both watch.
    vanStops = 3;
    await round.sweep();
    put(`liveTracking/${b}/location`, { lat: 51.8, lng: -0.15, updatedAt: Date.now() + 3000 });
    await tick();
    assert.strictEqual(loc(c).via, b);
    assert.strictEqual(loc(d).via, b);
    vanStops = 2;
    await round.sweep();
    assert.strictEqual(loc(d), null);

    // ── An order left "on the way" for days ──
    const e = await make({ bookingStatusId: 4 });
    const old = await bookingHistory.create({ bookingId: e, bookingStatusId: 4, date: today, time: '09:00' });
    await models.sequelize.query('UPDATE bookingHistories SET createdAt = NOW() - INTERVAL 3 DAY WHERE id = ?', { replacements: [old.id] });
    // Something else about it changes (a driver update): it does not come back as started now.
    await booking.update({ driverId: owner }, { where: { id: e } });
    await wait();
    r = await round.getRound(actor);
    assert.strictEqual(list(r), 'B:live:0 C:waiting:1 D:waiting:2', 'stuck order not in the round');
    assert.strictEqual(await round.viewForBooking(e), null);
    assert.strictEqual(await driverRoundStop.count({ where: { bookingId: e } }), 0);

    // The driver really sets off to it again (back to 3, then "on the way"): it joins, after the others.
    await setStatus(e, 3);
    const toE = await setOff(e);
    assert.match(toE.body, /3 stops before you/);
    r = await round.getRound(actor);
    assert.strictEqual(list(r), 'B:live:0 C:waiting:1 D:waiting:2 E:waiting:3');

    // A status change made where the history row comes later (admin path): joined on the re-check.
    const f = await make();
    const oldF = await bookingHistory.create({ bookingId: f, bookingStatusId: 4, date: today, time: '09:00' });
    await models.sequelize.query('UPDATE bookingHistories SET createdAt = NOW() - INTERVAL 2 DAY WHERE id = ?', { replacements: [oldF.id] });
    await booking.update({ bookingStatusId: 4 }, { where: { id: f } });
    await wait(50);
    await bookingHistory.create({ bookingId: f, bookingStatusId: 4, date: today, time: '10:30' });
    await wait(300);
    assert.strictEqual(await driverRoundStop.count({ where: { bookingId: f, closedAt: null } }), 0, 'first look: still the old row');
    await wait(5500);
    assert.strictEqual(await driverRoundStop.count({ where: { bookingId: f, closedAt: null } }), 1, 'the re-check adds it');

    // ── Rounds turned off: no copies at all, the driver app shares every trip itself ──
    assert.ok(mirror.activeRounds().some((x) => x.driverId === owner));
    roundsOn = false;
    await round.sweep();
    assert.deepStrictEqual(mirror.activeRounds(), []);
    roundsOn = true;

    console.log = console.info;
    console.info('driverRoundVan.db: OK');
  } finally {
    await driverRoundStop.destroy({ where: { bookingId: ids } });
    await bookingHistory.destroy({ where: { bookingId: ids }, force: true });
    await booking.destroy({ where: { id: ids }, force: true });
    mirror.stopAll();
    await models.sequelize.close();
  }
  process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
