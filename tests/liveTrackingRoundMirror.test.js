'use strict';

/**
 * utils/liveTrackingRoundMirror.js: the driver's position, written under one trip, is copied
 * into the other trips of the round whose customer may watch the van; never the road.
 */

const assert = require('assert');
const path = require('path');

/** In-memory RTDB per project: path -> value, with value listeners (first event = current value). */
function fakeDb() {
  const data = new Map();
  const listeners = new Map();
  const snap = (value) => ({ val: () => (value === undefined ? null : value) });
  return {
    data,
    listenerCount: () => [...listeners.values()].reduce((n, l) => n + l.length, 0),
    ref(p) {
      return {
        async set(value) {
          if (value == null) data.delete(p); else data.set(p, value);
          (listeners.get(p) || []).forEach((cb) => cb(snap(value)));
        },
        on(event, cb) {
          if (!listeners.has(p)) listeners.set(p, []);
          listeners.get(p).push(cb);
          cb(snap(data.get(p)));
        },
        off(event, cb) {
          listeners.set(p, (listeners.get(p) || []).filter((x) => x !== cb));
        },
      };
    },
  };
}

const dbs = { main: fakeDb(), old: fakeDb() };
let ready = ['main', 'old'];
const inject = (rel, exports) => {
  const p = require.resolve(path.join(__dirname, '..', rel));
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
};
inject('utils/firebaseProjects', {
  readyProjects: () => ready.map((projectId) => ({ projectId })),
  databaseFor: (id) => dbs[id],
});
inject('utils/rtdbAccess', { guarded: async (projectId, label, fn) => fn(dbs[projectId]) });

console.warn = () => {};
const mirror = require('../utils/liveTrackingRoundMirror');
const tick = () => new Promise((r) => setImmediate(r));
const loc = (db, id) => db.data.get(`liveTracking/${id}/location`);
const write = (db, id, value) => db.ref(`liveTracking/${id}/location`).set(value);

(async () => {
  const { main, old } = dbs;

  // One trip that is its own audience: nothing to copy, nobody listened to.
  assert.deepStrictEqual(mirror.setRound(50, { sources: [1], targets: [1] }), { active: false });
  assert.strictEqual(main.listenerCount(), 0);
  // No trip set off to: nothing.
  assert.deepStrictEqual(mirror.setRound(50, { sources: [], targets: [2] }), { active: false });
  // Nobody may watch: nothing.
  assert.deepStrictEqual(mirror.setRound(50, { sources: [1, 2], targets: [] }), { active: false });

  // Driver heading to 1, customer 2 may watch the van: 1 and 2 are listened to in both projects.
  let r = mirror.setRound(50, { sources: [1, 2], targets: [1, 2] });
  assert.strictEqual(r.active, true);
  assert.strictEqual(main.listenerCount(), 2);
  assert.strictEqual(old.listenerCount(), 2);

  await write(main, 1, { lat: 51.5, lng: -0.1, heading: 10, updatedAt: 1000 });
  await tick();
  assert.deepStrictEqual(loc(main, 2), { lat: 51.5, lng: -0.1, heading: 10, updatedAt: 1000, via: 1 }, 'copied, marked');
  assert.deepStrictEqual(loc(old, 2), { lat: 51.5, lng: -0.1, heading: 10, updatedAt: 1000, via: 1 }, 'into every project');
  assert.strictEqual(main.data.get('liveTracking/2/route'), undefined, 'never the road');
  assert.deepStrictEqual(loc(main, 1), { lat: 51.5, lng: -0.1, heading: 10, updatedAt: 1000 }, 'the source is not touched');

  // The copy under 2 is not copied back into 1 (it carries `via`).
  await tick();
  assert.strictEqual(loc(main, 1).via, undefined);

  // The same fix relayed from the other project: no second write, nothing older wins.
  await write(old, 1, { lat: 51.5, lng: -0.1, heading: 10, updatedAt: 1000 });
  await tick();
  assert.strictEqual(loc(main, 2).updatedAt, 1000);
  await write(main, 1, { lat: 1, lng: 1, updatedAt: 900 });
  await tick();
  assert.strictEqual(loc(main, 2).updatedAt, 1000, 'an older fix never moves the van back');

  // A newer one moves it.
  await write(main, 1, { lat: 51.6, lng: -0.2, updatedAt: 2000 });
  await tick();
  assert.strictEqual(loc(main, 2).lat, 51.6);

  // The app writes under the wrong trip (2, an old app or a stale current stop): customer 1 still
  // gets the van, as a copy.
  await write(main, 2, { lat: 51.7, lng: -0.3, updatedAt: 3000 });
  await tick();
  assert.deepStrictEqual(loc(main, 1), { lat: 51.7, lng: -0.3, updatedAt: 3000, via: 2 });

  // Rubbish is ignored.
  await write(main, 1, { lat: 'x', lng: 2, updatedAt: 9999 });
  await write(main, 1, null);
  await tick();
  assert.strictEqual(loc(main, 2).updatedAt, 3000, 'no copy of an unusable fix');

  // Customer 2 no longer may watch (setting lowered / became third): no more copies, even of a
  // newer fix. Its position is taken away by the round (setLiveTrackingQueue hideDriver).
  mirror.setRound(50, { sources: [1, 2], targets: [1] });
  await write(main, 1, { lat: 52, lng: 0, updatedAt: 4000 });
  await tick();
  assert.strictEqual(loc(main, 2).updatedAt, 3000, 'not a target any more');

  // Trip 2 is over: its listener goes.
  mirror.setRound(50, { sources: [1], targets: [1, 3] });
  assert.strictEqual(main.listenerCount(), 1);
  await write(main, 1, { lat: 52.1, lng: 0.1, updatedAt: 5000 });
  await tick();
  assert.strictEqual(loc(main, 3).via, 1, 'a trip that only watches (no writes of its own) gets copies');

  // A copy still on its way when the customer is taken off the list is removed again.
  let release;
  const gate = new Promise((res) => { release = res; });
  inject('utils/rtdbAccess', {
    guarded: async (projectId, label, fn) => { await gate; return fn(dbs[projectId]); },
  });
  delete require.cache[require.resolve('../utils/liveTrackingRoundMirror')];
  const slow = require('../utils/liveTrackingRoundMirror');
  slow.setRound(60, { sources: [10], targets: [10, 11] });
  await write(main, 10, { lat: 1, lng: 1, updatedAt: 100 });
  await tick();
  slow.setRound(60, { sources: [10], targets: [10] });
  release();
  for (let i = 0; i < 5; i += 1) await tick();
  assert.strictEqual(loc(main, 11), undefined, 'late copy cleared');
  slow.stopAll();
  inject('utils/rtdbAccess', { guarded: async (projectId, label, fn) => fn(dbs[projectId]) });

  // Different drivers do not mix.
  mirror.setRound(70, { sources: [20], targets: [20, 21] });
  await write(main, 1, { lat: 9, lng: 9, updatedAt: 6000 });
  await tick();
  assert.strictEqual(loc(main, 21), undefined, "driver 50's position never reaches driver 70's customer");

  // Stop everything (rounds turned off): no listeners left.
  mirror.stopAll();
  assert.strictEqual(main.listenerCount(), 0);
  assert.strictEqual(old.listenerCount(), 0);
  assert.deepStrictEqual(mirror.activeRounds(), []);

  // No RTDB configured: a no-op.
  ready = [];
  assert.deepStrictEqual(mirror.setRound(50, { sources: [1, 2], targets: [2] }), { active: false });

  console.log('liveTrackingRoundMirror.test.js: all assertions passed');
})().catch((e) => { console.error(e); process.exit(1); });
