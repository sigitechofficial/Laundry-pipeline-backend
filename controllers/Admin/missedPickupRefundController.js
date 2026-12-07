'use strict';

const ResponseHelper = require('../../utils/responseHelper');
const { ValidationError } = require('../../middlewares/universalErrorHandler');
const service = require('../../services/Admin/missedPickupRefundService');
const { zoneIdFromRequest, parseZoneId } = require('../../utils/adminZoneScope');

/**
 * GET /admin/missedPickupRefunds?zoneId=&search=&page=&limit=
 * Orders cancelled after missed pickups that still hold the customer's money.
 * Zone staff only see their zone (enforceAdminZoneScope fills zoneId).
 */
exports.list = async (req, res) => {
  const q = req.query || {};
  const data = await service.list({
    zoneId: parseZoneId(zoneIdFromRequest(req)),
    search: q.search ? String(q.search).trim().slice(0, 64) : null,
    page: q.page,
    limit: q.limit,
  });
  return ResponseHelper.success(res, 'Missed pickup refunds', data);
};

/**
 * POST /admin/missedPickupRefunds/:bookingId/settle  body: { confirm: true }
 * Refunds what was paid minus the no-show fee (or releases the hold) for one order.
 * Safe to repeat: a settled order is never refunded again.
 */
exports.settle = async (req, res) => {
  const bookingId = parseInt(req.params.bookingId, 10);
  if (!bookingId) throw new ValidationError('bookingId is required');
  if (req.body?.confirm !== true) {
    throw new ValidationError('Confirm the refund (confirm: true).', { code: 'CONFIRM_REQUIRED' });
  }
  const data = await service.settle({
    bookingId,
    adminUserId: req.user?.id || null,
    scopedZoneId: req.scopedZoneId || null,
  });
  const s = data.settlement || {};
  let message;
  if (data.alreadySettled) message = 'This order was already settled. Nothing more was refunded.';
  else if (s.status === 'failed') message = `The refund did not complete: ${s.error || 'unknown error'}. You can try again.`;
  else if (Number(s.refundAmount) > 0) message = 'Refund issued to the customer\'s card.';
  else if (s.holdReleased) message = 'The card hold was released.';
  else message = 'Settled. There was nothing to refund.';
  return ResponseHelper.success(res, message, data);
};
