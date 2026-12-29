'use strict';

const ResponseHelper = require('../../utils/responseHelper');
const driverHours = require('../../services/shared/driverHoursService');
const shifts = require('../../services/shared/driverShiftService');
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

const me = (req) => Number(req.user.id);

/** /agent/driver-shift: the driver's own shift. */
exports.getShift = async (req, res) => ResponseHelper.success(res, 'Shift', await shifts.getShift(me(req)));
exports.startShift = async (req, res) =>
  ResponseHelper.success(res, 'Shift started', await shifts.startShift(me(req), Number(shopAgentIdFromReq(req))));
exports.startBreak = async (req, res) => ResponseHelper.success(res, 'Break started', await shifts.startBreak(me(req)));
exports.endBreak = async (req, res) => ResponseHelper.success(res, 'Break ended', await shifts.endBreak(me(req)));
exports.endShift = async (req, res) => ResponseHelper.success(res, 'Shift ended', await shifts.endShift(me(req), req.body?.when));
/** POST /agent/driver-shift/still-working: the answer to "Still working?". */
exports.stillWorking = async (req, res) => ResponseHelper.success(res, 'Saved', await shifts.stillWorking(me(req)));
/** POST /agent/driver-hours/:employeeId/shift { action, when, reason }: the shop starts, pauses, resumes or ends it. */
exports.controlShift = async (req, res) =>
  ResponseHelper.success(res, 'Shift saved', await shifts.controlShift(req.params.employeeId, req.body, {
    role: 'shop', userId: me(req), shopOwnerId: Number(shopAgentIdFromReq(req)),
  }));
/** POST /agent/driver-shift/track: where the driver was (only while the shift runs). */
exports.addTrack = async (req, res) => ResponseHelper.success(res, 'Saved', await shifts.addTrack(me(req), req.body));
