'use strict';

const ResponseHelper = require('../../utils/responseHelper');
const adminRefundService = require('../../services/Admin/adminRefundService');
const {
  ValidationError,
  NotFoundError,
} = require('../../middlewares/universalErrorHandler');

exports.getRefundPreview = async (req, res) => {
  const bookingId = parseInt(req.params.bookingId || req.params.id, 10);
  if (!bookingId) throw new ValidationError('bookingId is required');

  const amount =
    req.query.amount != null && req.query.amount !== ''
      ? Number(req.query.amount)
      : null;

  try {
    const data = await adminRefundService.buildRefundPreview(bookingId, amount);
    return ResponseHelper.success(res, 'Refund preview', data);
  } catch (err) {
    if (err.statusCode === 404) throw new NotFoundError(err.message);
    if (err.statusCode === 400) throw new ValidationError(err.message);
    throw err;
  }
};

exports.issueRefund = async (req, res) => {
  const bookingId = parseInt(req.params.bookingId || req.params.id, 10);
  if (!bookingId) throw new ValidationError('bookingId is required');

  const body = req.body || {};
  try {
    const data = await adminRefundService.issueRefund(
      bookingId,
      {
        amount: body.amount,
        mode: body.mode,
        reason: body.reason,
        note: body.note,
        faultBy: body.faultBy,
        idempotencyKey: body.idempotencyKey,
      },
      req.user?.id || null
    );
    return ResponseHelper.success(res, data.message || 'Refund issued', data);
  } catch (err) {
    if (err.statusCode === 404) throw new NotFoundError(err.message);
    if (err.statusCode === 400) throw new ValidationError(err.message);
    throw err;
  }
};

exports.listRefunds = async (req, res) => {
  const bookingId = parseInt(req.params.bookingId || req.params.id, 10);
  if (!bookingId) throw new ValidationError('bookingId is required');
  const data = await adminRefundService.listRefundsForBooking(bookingId);
  // Automatic refunds that failed and are being retried (services/payments/refundRetryService.js).
  const retries = await require('../../services/payments/refundRetryService').listForBooking(bookingId);
  return ResponseHelper.success(res, 'Booking refunds', { refunds: data, retries });
};

/** Admin: run a failed automatic refund again now. */
exports.retryAutomaticRefund = async (req, res) => {
  const id = parseInt(req.params.retryId, 10);
  if (!id) throw new ValidationError('retryId is required');
  const retry = require('../../services/payments/refundRetryService');
  try {
    const result = await retry.retryNow(id, req.user?.id || null, parseInt(req.params.bookingId, 10));
    const ok = result.status === 'succeeded';
    return ResponseHelper.success(
      res,
      ok
        ? result.result?.refunded
          ? 'Refund sent to the card'
          : 'Nothing left to refund: the card already has the right amount'
        : `Refund failed again: ${result.result?.error || 'part of the refund failed'}`,
      { status: result.status, refunded: result.result?.refunded || 0, error: result.result?.error || null }
    );
  } catch (err) {
    if (err.statusCode === 404) throw new NotFoundError(err.message);
    if (err.statusCode === 400) throw new ValidationError(err.message);
    throw err;
  }
};

/** Admin: stop retrying an automatic refund (refunded by hand, or not wanted). */
exports.cancelAutomaticRefund = async (req, res) => {
  const id = parseInt(req.params.retryId, 10);
  if (!id) throw new ValidationError('retryId is required');
  try {
    const row = await require('../../services/payments/refundRetryService').cancel(id, req.user?.id || null, parseInt(req.params.bookingId, 10));
    return ResponseHelper.success(res, 'Automatic refund stopped', { status: row.status });
  } catch (err) {
    if (err.statusCode === 404) throw new NotFoundError(err.message);
    throw err;
  }
};
