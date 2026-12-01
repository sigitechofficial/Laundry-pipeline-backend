'use strict';

/**
 * In-app update prompts (services/app/appReleaseService.js):
 * version parsing and ordering, what an installed app is told, admin validation and
 * the "Publish & notify" push.
 *   node tests/appRelease.test.js
 */

const assert = require('assert');
// No database in CI: stand-in models (this test stubs what it uses).
const models = require('./helpers/stubModels')();
const svc = require('../services/app/appReleaseService');

(async () => {
    // Version parsing / ordering
    assert.strictEqual(svc.normalizeVersion('5.0.7+31'), '5.0.7');
    assert.strictEqual(svc.normalizeVersion(' v1.3.2 '), '1.3.2');
    assert.strictEqual(svc.normalizeVersion('1.2'), '1.2');
    assert.strictEqual(svc.normalizeVersion('abc'), null);
    assert.strictEqual(svc.normalizeVersion(''), null);
    assert.strictEqual(svc.compareVersions('1.2', '1.2.0'), 0);
    assert.strictEqual(svc.compareVersions('1.2.9', '1.2.10'), -1, 'numeric, not text, order');
    assert.strictEqual(svc.compareVersions('2.0', '1.9.9'), 1);

    // What the app is told
    const row = { latestVersion: '1.3.2', minimumVersion: '1.2.0', storeUrl: 'https://apps.apple.com/x', message: null };
    let s = svc.updateStatus(row, '1.3.2');
    assert.deepStrictEqual([s.updateAvailable, s.updateRequired], [false, false], 'up to date');
    s = svc.updateStatus(row, '1.2.9');
    assert.deepStrictEqual([s.updateAvailable, s.updateRequired], [true, false], 'older than latest: optional');
    s = svc.updateStatus(row, '1.1.0');
    assert.deepStrictEqual([s.updateAvailable, s.updateRequired], [true, true], 'older than minimum: required');
    s = svc.updateStatus(row, '1.4.0');
    assert.deepStrictEqual([s.updateAvailable, s.updateRequired], [false, false], 'newer than the store (TestFlight)');
    s = svc.updateStatus(row, 'garbage');
    assert.deepStrictEqual([s.updateAvailable, s.updateRequired], [false, false], 'unreadable version never blocks');
    s = svc.updateStatus({ latestVersion: null, minimumVersion: null, storeUrl: 'u' }, '1.0.0');
    assert.deepStrictEqual([s.updateAvailable, s.updateRequired], [false, false], 'nothing set: no prompt');
    s = svc.updateStatus(null, '1.0.0');
    assert.strictEqual(s.updateAvailable, false, 'no row: no prompt');

    // Bad input to the public endpoint
    await assert.rejects(() => svc.versionStatus({ app: 'driver', platform: 'ios', version: '1' }), /app must be/);
    await assert.rejects(() => svc.versionStatus({ app: 'customer', platform: 'web', version: '1' }), /platform must be/);

    // Admin save: validation (model stubbed)
    const stored = {
        app: 'customer', platform: 'ios', latestVersion: null, minimumVersion: null,
        storeUrl: 'https://apps.apple.com/gb/app/just-drycleans/id6761721424', message: null,
        update(patch) { Object.assign(this, patch); return this; }, toJSON() { return { ...this }; },
    };
    const realFindOne = models.appRelease.findOne;
    models.appRelease.findOne = async () => stored;
    try {
        await assert.rejects(() => svc.updateRelease({ app: 'customer', platform: 'ios' }, { latestVersion: '1.x' }), /look like 1.2.3/);
        await assert.rejects(() => svc.updateRelease({ app: 'customer', platform: 'ios' }, { minimumVersion: '1.0.0' }), /latest version before a minimum/);
        await assert.rejects(() => svc.updateRelease({ app: 'customer', platform: 'ios' }, { latestVersion: '1.3.0', minimumVersion: '1.4.0' }), /cannot be newer/);
        await assert.rejects(() => svc.updateRelease({ app: 'customer', platform: 'ios' }, { storeUrl: 'https://play.google.com/store/apps/details?id=x' }), /App Store/);
        await assert.rejects(() => svc.updateRelease({ app: 'customer', platform: 'ios' }, { storeUrl: 'http://apps.apple.com/x' }), /App Store/);
        await assert.rejects(() => svc.notifyUsers({ app: 'customer', platform: 'ios' }, {}, { sendAdminPush: async () => ({}) }), /latest version before notifying/);

        const saved = await svc.updateRelease({ app: 'customer', platform: 'ios' }, { latestVersion: '1.3.0+12', minimumVersion: '1.2.0', message: '  New look  ' });
        assert.deepStrictEqual([saved.latestVersion, saved.minimumVersion, saved.message], ['1.3.0', '1.2.0', 'New look']);
        const cleared = await svc.updateRelease({ app: 'customer', platform: 'ios' }, { minimumVersion: '' });
        assert.strictEqual(cleared.minimumVersion, null, 'empty clears the minimum');

        // Publish & notify: customers audience, app_update payload, recorded
        let sent;
        const out = await svc.notifyUsers({ app: 'customer', platform: 'ios' }, { adminId: 8 }, {
            sendAdminPush: async (payload, actor) => { sent = { payload, actor }; return { usersDelivered: 3, targetedUsers: 4 }; },
        });
        assert.strictEqual(sent.payload.audience, 'customers');
        assert.strictEqual(sent.payload.mode, 'broadcast');
        assert.strictEqual(sent.payload.confirmBroadcast, true, 'admin send is a confirmed broadcast');
        assert.notStrictEqual(sent.payload.dryRun, true);
        assert.strictEqual(sent.payload.data.type, 'app_update');
        assert.strictEqual(sent.payload.data.latestVersion, '1.3.0');
        assert.strictEqual(sent.payload.body, 'New look', 'the admin message is the body');
        assert.strictEqual(sent.actor.adminId, 8);
        assert.strictEqual(out.notifiedVersion, '1.3.0');
        assert.ok(out.notifiedAt);

        stored.app = 'agent';
        await svc.notifyUsers({ app: 'agent', platform: 'ios' }, {}, {
            sendAdminPush: async (payload) => { sent = { payload }; return {}; },
        });
        assert.strictEqual(sent.payload.audience, 'agents', 'shop app goes to shops');
    } finally {
        models.appRelease.findOne = realFindOne;
    }

    // Versions installed apps report, and the warning when "latest" is older than them
    const hash = {};
    const fakeRedis = {
        isReady: true,
        hIncrBy: async (k, f, n) => { hash[k] = hash[k] || {}; hash[k][f] = (Number(hash[k][f]) || 0) + n; },
        expire: async () => true,
        hGetAll: async (k) => hash[k] || {},
    };
    await svc.recordSeenVersion('customer', 'android', '5.0.5+11', { redis: fakeRedis });
    await svc.recordSeenVersion('customer', 'android', '5.0.5', { redis: fakeRedis });
    await svc.recordSeenVersion('customer', 'android', '5.0.4', { redis: fakeRedis });
    await svc.recordSeenVersion('customer', 'android', 'junk', { redis: fakeRedis });
    assert.deepStrictEqual(await svc.seenVersions('customer', 'android', { redis: fakeRedis }), [
        { version: '5.0.5', opens: 2 },
        { version: '5.0.4', opens: 1 },
    ]);
    const realFindAll = models.appRelease.findAll;
    models.appRelease.findAll = async () => [{ app: 'customer', platform: 'android', latestVersion: '1.4.4', storeUrl: 'u' }];
    try {
        const [row] = await svc.listReleases({ redis: fakeRedis });
        assert.strictEqual(row.highestSeenVersion, '5.0.5');
        assert.strictEqual(row.latestBelowInstalled, true, '1.4.4 is older than what is installed');
    } finally {
        models.appRelease.findAll = realFindAll;
    }

    console.log('appRelease.test.js: ok');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
