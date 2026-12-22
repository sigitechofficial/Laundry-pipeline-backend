'use strict';

/** Customer → Refer a friend (services/referrals/referralService.js, docs/REFERRALS.md). */

const referrals = require('../../services/referrals/referralService');
const { ValidationError } = require('../../middlewares/universalErrorHandler');

module.exports = {
  /** GET /customer/referral — my code, link, offer, friends and rewards. */
  async mine(req, res) {
    res.json({ success: true, data: await referrals.customerView(req.user.id) });
  },

  /**
   * GET /customer/referral/check?code= (no sign-in: website landing page and sign-up form)
   * → { valid, code, inviterFirstName, offerLabel } or { valid: false, reason }
   */
  async check(req, res) {
    const code = String(req.query?.code ?? '').trim();
    if (!code) throw new ValidationError('Enter a referral code');
    res.json({ success: true, data: await referrals.describeCode(code) });
  },

  /** POST /customer/referral/apply { code } — a new customer adds a friend's code after joining. */
  async apply(req, res) {
    const code = String(req.body?.code ?? '').trim();
    if (!code) throw new ValidationError('Enter a referral code');
    const source = ['app', 'website', 'link'].includes(req.body?.source) ? req.body.source : 'app';
    const { referral } = await referrals.linkReferral({
      refereeId: req.user.id,
      code,
      source,
      deviceId: req.body?.deviceId || null,
    });
    const view = await referrals.customerView(req.user.id);
    res.json({
      success: true,
      message: referral.status === 'review'
        ? 'Thanks! Your referral is being checked. The offer is ready once it is approved.'
        : `Referral code added. ${view.invitedBy?.offerLabel ? `${view.invitedBy.offerLabel} is ready at checkout.` : ''}`.trim(),
      data: view,
    });
  },
};
