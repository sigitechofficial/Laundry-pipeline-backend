'use strict';

/**
 * Live-tracking sessions: a driver who opens an order again after most of a day gets a fresh
 * start (the cleanup removes sessions open for 24 h), and an admin's status change opens and
 * closes the customer's live map as a driver's does.
 */

const assert = require('assert');
const path = require('path');

const root = path.join(__dirname, '..');
function stub(rel, exports) {
    const file = require.resolve(path.join(root, rel));
    require.cache[file] = { id: file, filename: file, loaded: true, exports };
}

const metas = new Map();
const refAt = (p) => ({
    child: (c) => refAt(`${p}/${c}`),
    async once() { const v = metas.get(p) ?? null; return { val: () => v, exists: () => v !== null }; },
    async set(v) { metas.set(p, v); },
    async update(v) { metas.set(p, { ...(metas.get(p) || {}), ...v }); },
});
const row = { id: 7, customerId: 2, driverId: 192, bookingStatusId: 3, pickupAddresId: 1 };
const history = [];

stub('models', {
    addressDb: { findOne: async () => ({ lat: '51.5', lng: '-0.2' }) },
    users: { findByPk: async () => ({ firstName: 'Test', lastName: 'Driver', phoneNum: '0123456789' }) },
    booking: {
        findByPk: async () => row,
        update: async (v) => Object.assign(row, v),
    },
    bookingHistory: { create: async (v) => history.push(v) },
});
stub('utils/firebaseProjects', { readyProjects: () => [{ projectId: 'p' }], getProject: () => ({}) });
stub('utils/rtdbAccess', { withTimeout: (p) => p, guarded: async (_id, _what, fn) => fn({ ref: refAt }) });
stub('utils/liveTrackingBridge', { ensureBridge: () => ({ active: false }), stopBridge: () => false });
stub('utils/countryTimeZone', { bookingWallClockNow: async () => ({ date: '2026-12-16', time: '12:00:00' }) });

const { openLiveTrackingSession } = require('../utils/liveTrackingRtdb');
const { applyAdminStatusChange } = require('../services/Admin/adminOrderStatusChange');

const HOUR = 60 * 60 * 1000;
const meta = () => metas.get('liveTracking/7/meta');
const setStart = (hoursAgo) => metas.set('liveTracking/7/meta', {
    active: true, agentId: 192, startedAt: Date.now() - hoursAgo * HOUR,
});
const age = () => (Date.now() - meta().startedAt) / HOUR;
const tick = () => new Promise((r) => setTimeout(r, 20));

(async () => {
    const log = console.log;
    console.log = () => {};
    const driver = { bookingId: 7, leg: 'pickup', agentId: 192, bookingRow: row, publisherProjectId: 'p' };

    setStart(1);
    await openLiveTrackingSession(driver);
    assert.ok(age() > 0.9, 'a running trip keeps its start');

    setStart(20);
    await openLiveTrackingSession({ ...driver, publisherProjectId: null });
    assert.ok(age() > 19, 'the customer opening the map does not renew it');

    await openLiveTrackingSession(driver);
    assert.ok(age() < 0.1, 'the driver opening the order again starts afresh');
    assert.strictEqual(meta().publisherProjectId, 'p');

    metas.clear();
    await applyAdminStatusChange(7, { from: 3, to: 4 }, { adminUserId: 1 });
    await tick();
    assert.strictEqual(meta().active, true, 'admin: out for pickup opens the map');
    assert.strictEqual(meta().agentId, 192);

    await applyAdminStatusChange(7, { from: 4, to: 7 }, { adminUserId: 1 });
    await tick();
    assert.strictEqual(meta().active, false, 'admin: collected closes it');
    assert.strictEqual(meta().closeReason, 'admin_status_7');
    assert.strictEqual(history.length, 2);

    console.log = log;
    console.log('liveTrackingSession: OK');
})().catch((err) => { console.error(err); process.exit(1); });
