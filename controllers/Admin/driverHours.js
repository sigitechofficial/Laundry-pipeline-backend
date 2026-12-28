'use strict';

const ResponseHelper = require('../../utils/responseHelper');
const driverHours = require('../../services/shared/driverHoursService');

/** GET /admin/driverHours/:driverId?from&to */
exports.getHours = async (req, res) =>
  ResponseHelper.success(res, 'Driver hours', await driverHours.getDriverHours(req.params.driverId, req.query));

/** PATCH /admin/driverHours/:driverId/trips/:tripId { startedAt, endedAt, reason } */
exports.correctTrip = async (req, res) =>
  ResponseHelper.success(res, 'Trip time saved',
    await driverHours.correctTrip(req.params.driverId, req.params.tripId, req.body, Number(req.user?.id) || null));
