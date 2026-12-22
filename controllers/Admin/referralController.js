'use strict';

/** Admin → Referrals (services/referrals/referralService.js, docs/REFERRALS.md). */

const referrals = require('../../services/referrals/referralService');
const { ForbiddenError } = require('../../middlewares/universalErrorHandler');

// Referrals cross zones (an inviter and a friend can live anywhere): zone staff do not see them.
function assertPlatformScope(req) {
  const scope = req.adminAuthz || null;
  if (scope && !scope.isPlatformAdmin && scope.roleScope === 'zone') {
    throw new ForbiddenError('Referrals are only for platform admins');
  }
}

const ok = (res, data) => res.json({ success: true, data });

module.exports = {
  /** GET /admin/referrals/summary?from=&to= */
  async summary(req, res) {
    assertPlatformScope(req);
    const [totals, settings] = await Promise.all([
      referrals.totals({ from: req.query.from, to: req.query.to }),
      referrals.getSettings(),
    ]);
    ok(res, { totals, settings: settings.settings });
  },

  /** GET /admin/referrals?search=&status=&rewardStatus=&progress=review&referrerId=&from=&to=&page=&limit=&export=1 */
  async list(req, res) {
    assertPlatformScope(req);
    ok(res, await referrals.listReferrals(req.query));
  },

  /** GET /admin/referrals/referrers?search=&from=&to=&sort=friends|discount|rewards|recent&page=&limit= */
  async referrers(req, res) {
    assertPlatformScope(req);
    ok(res, await referrals.listReferrers(req.query));
  },

  /** GET /admin/referrals/customer/:customerId — the customer page card. */
  async customer(req, res) {
    assertPlatformScope(req);
    ok(res, await referrals.customerOverview(Number(req.params.customerId)));
  },

  /** GET /admin/referrals/settings — current settings + every saved version. */
  async getSettings(req, res) {
    assertPlatformScope(req);
    ok(res, await referrals.getSettings());
  },

  /** PUT /admin/referrals/settings */
  async saveSettings(req, res) {
    assertPlatformScope(req);
    ok(res, await referrals.saveSettings(req.body || {}, req.user?.id, req.adminAuthz || null));
  },

  /** GET /admin/referrals/:id — one referral with its full history. */
  async getOne(req, res) {
    assertPlatformScope(req);
    ok(res, await referrals.getReferral(Number(req.params.id)));
  },

  /** POST /admin/referrals/:id/review { decision: 'approve'|'reject', note } */
  async review(req, res) {
    assertPlatformScope(req);
    ok(res, await referrals.review(Number(req.params.id), req.body || {}, req.user?.id));
  },
};
