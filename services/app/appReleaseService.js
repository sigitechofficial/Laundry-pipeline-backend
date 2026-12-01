'use strict';

/**
 * In-app update prompts for the customer and shop (agent) apps.
 *
 * Admin keeps one row per app and platform (appReleases): the version now live in
 * the store (latestVersion) and, optionally, the oldest version still allowed
 * (minimumVersion). An installed app sends its own version to GET /app/version and
 * gets back what to show:
 *   - updateRequired  older than minimumVersion  → blocking "Update now" screen
 *   - updateAvailable older than latestVersion   → "Update available" with Later
 * "Publish & notify" pushes the update notice to every user of that app.
 */

const { appRelease } = require('../../models');
const { ValidationError, NotFoundError } = require('../../middlewares/universalErrorHandler');

const APPS = Object.freeze(['customer', 'agent']);
const PLATFORMS = Object.freeze(['android', 'ios']);
const VERSION_RE = /^\d{1,5}(\.\d{1,5}){0,3}$/;
const STORE_HOSTS = Object.freeze({
    android: ['play.google.com'],
    ios: ['apps.apple.com', 'itunes.apple.com'],
});
const MAX_MESSAGE = 300;
const APP_NAMES = Object.freeze({ customer: 'Just Drycleans', agent: 'Just Drycleans Agent' });

/** "5.0.7+31" / "v1.3.2" / " 1.2 " → "5.0.7" / "1.3.2" / "1.2"; anything else → null. */
function normalizeVersion(value) {
    if (value === undefined || value === null) return null;
    const v = String(value).trim().replace(/^v/i, '').split(/[+\s-]/)[0];
    return VERSION_RE.test(v) ? v : null;
}

/** -1 / 0 / 1 for a < b, equal, a > b; missing parts count as 0 ("1.2" == "1.2.0"). */
function compareVersions(a, b) {
    const pa = a.split('.').map(Number);
    const pb = b.split('.').map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
        const x = pa[i] || 0;
        const y = pb[i] || 0;
        if (x !== y) return x < y ? -1 : 1;
    }
    return 0;
}

function assertApp(app) {
    const a = String(app || '').trim().toLowerCase();
    if (!APPS.includes(a)) throw new ValidationError(`app must be one of: ${APPS.join(', ')}`);
    return a;
}

function assertPlatform(platform) {
    const p = String(platform || '').trim().toLowerCase();
    if (!PLATFORMS.includes(p)) throw new ValidationError(`platform must be one of: ${PLATFORMS.join(', ')}`);
    return p;
}

/**
 * What an installed app should show. Pure: the row and the app's own version in,
 * the prompt out. An unreadable installed version never blocks anyone.
 */
function updateStatus(row, installedVersion) {
    const current = normalizeVersion(installedVersion);
    const latest = normalizeVersion(row && row.latestVersion);
    const minimum = normalizeVersion(row && row.minimumVersion);
    const updateRequired = Boolean(current && minimum && compareVersions(current, minimum) < 0);
    const updateAvailable = Boolean(
        updateRequired || (current && latest && compareVersions(current, latest) < 0)
    );
    return {
        currentVersion: current,
        latestVersion: latest,
        minimumVersion: minimum,
        updateAvailable,
        updateRequired,
        storeUrl: (row && row.storeUrl) || null,
        message: (row && row.message) || null,
    };
}

async function findRow(app, platform) {
    const row = await appRelease.findOne({ where: { app, platform } });
    if (!row) throw new NotFoundError(`No release record for ${app} on ${platform}`);
    return row;
}

const SEEN_TTL_SECONDS = 30 * 24 * 60 * 60;
const seenKey = (app, platform) => `appver:seen:${app}:${platform}`;

function redisClient(deps = {}) {
    if (deps.redis !== undefined) return deps.redis;
    try {
        return require('../../redis/redis');
    } catch (_) {
        return null;
    }
}

/**
 * Count the version an installed app reports (last 30 days), so the admin page
 * can show which versions are really in use. Never throws or delays the answer.
 */
async function recordSeenVersion(app, platform, version, deps = {}) {
    const v = normalizeVersion(version);
    const redis = redisClient(deps);
    if (!v || !redis?.isReady) return;
    try {
        await redis.hIncrBy(seenKey(app, platform), v, 1);
        await redis.expire(seenKey(app, platform), SEEN_TTL_SECONDS);
    } catch (_) {
        /* counting is best effort */
    }
}

/** Versions in use for one app and platform, most opens first: [{ version, opens }]. */
async function seenVersions(app, platform, deps = {}) {
    const redis = redisClient(deps);
    if (!redis?.isReady) return [];
    try {
        const all = await redis.hGetAll(seenKey(app, platform));
        return Object.entries(all || {})
            .map(([version, n]) => ({ version, opens: Number(n) || 0 }))
            .sort((x, y) => y.opens - x.opens || compareVersions(y.version, x.version));
    } catch (_) {
        return [];
    }
}

/** GET /app/version?app=&platform=&version= (public: the apps call it before sign-in). */
async function versionStatus({ app, platform, version }, deps = {}) {
    const a = assertApp(app);
    const p = assertPlatform(platform);
    const row = await appRelease.findOne({ where: { app: a, platform: p } });
    recordSeenVersion(a, p, version, deps).catch(() => {});
    return { app: a, platform: p, ...updateStatus(row, version) };
}

function toAdminRow(row) {
    const r = row.toJSON ? row.toJSON() : row;
    return {
        app: r.app,
        platform: r.platform,
        appName: APP_NAMES[r.app] || r.app,
        latestVersion: r.latestVersion || null,
        minimumVersion: r.minimumVersion || null,
        storeUrl: r.storeUrl,
        message: r.message || null,
        notifiedVersion: r.notifiedVersion || null,
        notifiedAt: r.notifiedAt || null,
        updatedAt: r.updatedAt || null,
    };
}

/**
 * Admin list. Each row carries the versions installed apps report (last 30
 * days) and a warning when the latest version set here is older than versions
 * already in use (then nobody is offered the update).
 */
async function listReleases(deps = {}) {
    const rows = await appRelease.findAll({ order: [['app', 'ASC'], ['platform', 'ASC']] });
    return Promise.all(rows.map(async (r) => {
        const out = toAdminRow(r);
        const seen = await seenVersions(out.app, out.platform, deps);
        const highest = seen.reduce(
            (best, s) => (!best || compareVersions(s.version, best) > 0 ? s.version : best), null);
        out.seenVersions = seen.slice(0, 6);
        out.highestSeenVersion = highest;
        out.latestBelowInstalled = Boolean(
            out.latestVersion && highest && compareVersions(out.latestVersion, highest) < 0
        );
        return out;
    }));
}

function cleanVersionInput(value, label) {
    if (value === undefined) return undefined;
    if (value === null || String(value).trim() === '') return null;
    const v = normalizeVersion(value);
    if (!v) throw new ValidationError(`${label} must look like 1.2.3`);
    return v;
}

function cleanStoreUrl(value, platform) {
    if (value === undefined) return undefined;
    let url;
    try {
        url = new URL(String(value).trim());
    } catch (_) {
        throw new ValidationError('storeUrl must be a full https:// store link');
    }
    if (url.protocol !== 'https:' || !STORE_HOSTS[platform].includes(url.hostname)) {
        throw new ValidationError(
            `storeUrl must be a ${platform === 'ios' ? 'App Store (apps.apple.com)' : 'Google Play (play.google.com)'} link`
        );
    }
    return url.toString();
}

/** PUT admin: set the live store version, the minimum allowed version and the message. */
async function updateRelease({ app, platform }, body = {}) {
    const a = assertApp(app);
    const p = assertPlatform(platform);
    const row = await findRow(a, p);

    const latestVersion = cleanVersionInput(body.latestVersion, 'Latest version');
    const minimumVersion = cleanVersionInput(body.minimumVersion, 'Minimum version');
    const storeUrl = cleanStoreUrl(body.storeUrl, p);
    let message;
    if (body.message !== undefined) {
        message = body.message === null ? null : String(body.message).trim() || null;
        if (message && message.length > MAX_MESSAGE) {
            throw new ValidationError(`message must be ${MAX_MESSAGE} characters or fewer`);
        }
    }

    const nextLatest = latestVersion !== undefined ? latestVersion : normalizeVersion(row.latestVersion);
    const nextMinimum = minimumVersion !== undefined ? minimumVersion : normalizeVersion(row.minimumVersion);
    if (nextMinimum && !nextLatest) {
        throw new ValidationError('Set the latest version before a minimum version');
    }
    if (nextMinimum && nextLatest && compareVersions(nextMinimum, nextLatest) > 0) {
        throw new ValidationError('Minimum version cannot be newer than the latest version');
    }

    const patch = {};
    if (latestVersion !== undefined) patch.latestVersion = latestVersion;
    if (minimumVersion !== undefined) patch.minimumVersion = minimumVersion;
    if (storeUrl !== undefined) patch.storeUrl = storeUrl;
    if (message !== undefined) patch.message = message;
    if (Object.keys(patch).length) await row.update(patch);
    return toAdminRow(row);
}

/**
 * POST admin: push "update available" to every user of the app (customers or shops,
 * staff included). The push carries type=app_update so a tap opens the store.
 * @param {Function} [deps.sendAdminPush] the admin broadcast sender (injected in tests)
 */
async function notifyUsers({ app, platform }, actor = {}, deps = {}) {
    const a = assertApp(app);
    const p = assertPlatform(platform);
    const row = await findRow(a, p);
    const latest = normalizeVersion(row.latestVersion);
    if (!latest) throw new ValidationError('Set the latest version before notifying users');

    const send = deps.sendAdminPush || require('../Admin/adminPushNotificationService').sendAdminPush;
    const appName = APP_NAMES[a];
    const title = `${appName} update available`;
    const body = row.message || `Version ${latest} is ready. Update now for the latest fixes and features.`;
    const result = await send(
        {
            audience: a === 'customer' ? 'customers' : 'agents',
            mode: 'broadcast',
            // The admin page asks "Send to all?" before calling this.
            confirmBroadcast: true,
            title,
            body,
            data: { type: 'app_update', app: a, latestVersion: latest },
        },
        actor
    );
    await row.update({ notifiedVersion: latest, notifiedAt: new Date() });
    return { ...toAdminRow(row), push: result };
}

module.exports = {
    APPS,
    PLATFORMS,
    normalizeVersion,
    compareVersions,
    updateStatus,
    versionStatus,
    listReleases,
    updateRelease,
    notifyUsers,
    recordSeenVersion,
    seenVersions,
};
