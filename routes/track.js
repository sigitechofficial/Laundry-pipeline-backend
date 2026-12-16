'use strict';

/**
 * Website "Track your order" (no sign-in):
 *   POST /track  { orderNumber, postcodeOrEmail? }
 * POST, so order numbers, postcodes and emails stay out of URLs and access logs.
 */
const express = require('express');
const rateLimitLib = require('express-rate-limit');
const asyncMiddleware = require('../middlewares/asyncHandler');
const { TooManyRequestsError } = require('../middlewares/universalErrorHandler');
const ResponseHelper = require('../utils/responseHelper');
const { trackPublicOrder } = require('../services/publicOrderTrackingService');

const router = express.Router();
const rateLimit = rateLimitLib.rateLimit || rateLimitLib;
const trackLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res, next) =>
    next(new TooManyRequestsError('Too many requests. Please wait a few minutes and try again.', { retryAfterSeconds: 900 })),
});

router.post('/', trackLimit, asyncMiddleware(async (req, res) => {
  const body = req.body || {};
  const data = await trackPublicOrder({
    orderNumber: body.orderNumber,
    postcodeOrEmail: body.postcodeOrEmail,
    ip: req.ip,
  });
  res.set('Cache-Control', 'no-store');
  return ResponseHelper.success(res, 'Order found', data);
}));

module.exports = router;
