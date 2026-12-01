'use strict';

const ResponseHelper = require('../utils/responseHelper');
const appReleaseService = require('../services/app/appReleaseService');

/** Public: GET /app/version?app=customer|agent&platform=android|ios&version=1.2.3 */
exports.versionStatus = async (req, res) => {
    const data = await appReleaseService.versionStatus(req.query || {});
    res.set('Cache-Control', 'no-store');
    return ResponseHelper.success(res, 'App version status', data);
};

function actorFromReq(req) {
    const u = req.user || {};
    const name = [u.firstName, u.lastName].filter(Boolean).join(' ').trim();
    return { adminId: u.id || null, adminName: name || u.email || null };
}

/** Admin: GET /admin/notifications/app-updates */
exports.list = async (req, res) => {
    const releases = await appReleaseService.listReleases();
    return ResponseHelper.success(res, 'App releases', { releases });
};

/** Admin: PUT /admin/notifications/app-updates/:app/:platform */
exports.update = async (req, res) => {
    const release = await appReleaseService.updateRelease(req.params, req.body || {});
    return ResponseHelper.success(res, 'App release saved', { release });
};

/** Admin: POST /admin/notifications/app-updates/:app/:platform/notify */
exports.notify = async (req, res) => {
    const data = await appReleaseService.notifyUsers(req.params, actorFromReq(req));
    const p = data.push || {};
    const msg = `Update notice sent: ${p.usersDelivered ?? 0}/${p.targetedUsers ?? 0} users delivered`;
    return ResponseHelper.success(res, msg, data);
};
