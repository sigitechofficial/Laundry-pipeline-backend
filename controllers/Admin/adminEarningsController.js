"use strict";

const ResponseHelper = require("../../utils/responseHelper");
const adminEarningsService = require("../../services/Admin/adminEarningsService");
const { zoneIdFromRequest } = require("../../utils/adminZoneScope");

async function listAdminEarningsByShop(req, res) {
  const data = await adminEarningsService.listByShop(req.query || {}, {
    zoneId: zoneIdFromRequest(req),
  });
  return ResponseHelper.success(res, "Admin earnings by shop", data);
}

async function getAdminEarningsForShop(req, res) {
  const data = await adminEarningsService.forShop(req.params.shopId, req.query || {});
  return ResponseHelper.success(res, "Admin earnings for shop", data);
}

module.exports = { listAdminEarningsByShop, getAdminEarningsForShop };
