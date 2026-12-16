'use strict';

const ResponseHelper = require('../../utils/responseHelper');
const { NotFoundError, ValidationError } = require('../../middlewares/universalErrorHandler');
const { getBookingTracking, listActiveTracking } = require('../../utils/liveTrackingAdmin');

/** Zone staff: the zone forced by their login. Platform admin: the zone they filtered on, if any. */
function zoneOf(req) {
  const forced = req.scopedZoneId;
  const value = forced != null ? forced : req.query && req.query.zoneId;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** GET /admin/live-tracking: every driver heading to a pickup or delivery. */
async function listLiveTracking(req, res) {
  const out = await listActiveTracking({ zoneId: zoneOf(req) });
  return ResponseHelper.success(res, 'Live tracking', out);
}

/** GET /admin/live-tracking/:bookingId: one order's driver, destination and road line. */
async function getLiveTracking(req, res) {
  const bookingId = parseInt(req.params.bookingId, 10);
  if (!Number.isFinite(bookingId) || bookingId <= 0) throw new ValidationError('bookingId is required');
  const out = await getBookingTracking(bookingId, { zoneId: zoneOf(req) });
  if (!out) throw new NotFoundError(`Booking ${bookingId} not found`);
  return ResponseHelper.success(res, 'Live tracking', out);
}

module.exports = { listLiveTracking, getLiveTracking, zoneOf };
