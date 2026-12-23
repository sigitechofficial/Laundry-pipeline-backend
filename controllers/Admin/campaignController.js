'use strict';

const campaignService = require('../../services/Admin/campaignService');
const { ForbiddenError } = require('../../middlewares/universalErrorHandler');

/** A campaign's budget and dates cover every zone's offers. */
function assertAllZones(req) {
  if (req.scopedZoneId) throw new ForbiddenError('A campaign covers every zone, so only staff who work in all zones can change it');
}

module.exports = {
  async create(req, res) {
    const row = await campaignService.createCampaign(req.body, req.user?.id);
    res.status(201).json({ success: true, data: row });
  },

  async list(req, res) {
    const result = await campaignService.listCampaigns(req.query);
    res.json({ success: true, ...result });
  },

  async getById(req, res) {
    const row = await campaignService.getCampaignById(req.params.id);
    res.json({ success: true, data: row });
  },

  async update(req, res) {
    assertAllZones(req);
    const row = await campaignService.updateCampaign(req.params.id, req.body, req.user?.id);
    res.json({ success: true, data: row });
  },

  /** GET /admin/campaigns/:id/report?from=&to=&inRange=1 — budget, spent, remaining, per promotion, by zone/day. */
  async report(req, res) {
    const { restrictedZoneOf } = require('../../services/Admin/promotionAdminService');
    const { campaignReport } = require('../../services/promotions/promotionReportService');
    const data = await campaignReport(req.params.id, {
      from: req.query.from,
      to: req.query.to,
      inRange: req.query.inRange,
      restrictedZoneId: restrictedZoneOf(req.adminAuthz || null),
    });
    res.json({ success: true, data });
  },

  async remove(req, res) {
    assertAllZones(req);
    const result = await campaignService.deleteCampaign(req.params.id, req.user?.id);
    res.json({ success: true, ...result });
  },
};
