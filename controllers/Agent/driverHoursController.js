'use strict';

const ResponseHelper = require('../../utils/responseHelper');
const driverHours = require('../../services/shared/driverHoursService');
const { shopAgentIdFromReq } = require('../../utils/shopAgentContext');

const canSeeTeam = (req) => !req.isShopEmployee || req.capabilities?.canViewStaffActivity === true;

/** GET /agent/driver-hours?from&to&employeeId: my own hours; the shop may open its drivers'. */
exports.getHours = async (req, res) => {
  const asked = Number(req.query?.employeeId);
  // A driver always gets their own, whatever id the app sends.
  const driverId = asked && canSeeTeam(req) ? asked : Number(req.user.id);
  const data = await driverHours.getDriverHours(driverId, req.query, { shopOwnerId: Number(shopAgentIdFromReq(req)) });
  return ResponseHelper.success(res, 'Driver hours', data);
};

/** GET /agent/driver-hours/team?from&to: every driver of the shop with their totals. */
exports.getTeamHours = async (req, res) =>
  ResponseHelper.success(res, 'Team hours', await driverHours.getShopHours(shopAgentIdFromReq(req), req.query));
