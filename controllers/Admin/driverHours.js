'use strict';

const ResponseHelper = require('../../utils/responseHelper');
const driverHours = require('../../services/shared/driverHoursService');
const { saveShift, controlShift, removeShift } = require('../../services/shared/driverShiftService');

/** GET /admin/driverHours/:driverId?from&to */
exports.getHours = async (req, res) =>
  ResponseHelper.success(res, 'Driver hours', await driverHours.getDriverHours(req.params.driverId, req.query));

/** PATCH /admin/driverHours/:driverId/trips/:tripId { startedAt, endedAt, reason } */
exports.correctTrip = async (req, res) =>
  ResponseHelper.success(res, 'Trip time saved',
    await driverHours.correctTrip(req.params.driverId, req.params.tripId, req.body, Number(req.user?.id) || null));

/** POST /admin/driverHours/:driverId/shifts and PATCH …/shifts/:shiftId { startedAt, endedAt, breakMinutes, reason } */
exports.saveShift = async (req, res) =>
  ResponseHelper.success(res, 'Shift saved',
    await saveShift(req.params.driverId, req.params.shiftId ?? null, req.body, Number(req.user?.id) || null));

/** PATCH /admin/driverHours/:driverId/shift { action: start|pause|resume|end, when, reason }: the shift now. */
exports.controlShift = async (req, res) =>
  ResponseHelper.success(res, 'Shift saved',
    await controlShift(req.params.driverId, req.body, { role: 'admin', userId: Number(req.user?.id) || null }));

/** DELETE /admin/driverHours/:driverId/shifts/:shiftId { reason } */
exports.removeShift = async (req, res) =>
  ResponseHelper.success(res, 'Shift deleted',
    await removeShift(req.params.driverId, req.params.shiftId, req.body, Number(req.user?.id) || null));
