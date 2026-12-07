'use strict';

/**
 * Public support routes (no app session):
 *   /support/guest/...      website "report a problem" without signing in (order + OTP)
 *   /support/files/:id      ticket photos through short-lived signed links
 */
const express = require('express');
const multer = require('multer');
const rateLimitLib = require('express-rate-limit');
const asyncMiddleware = require('../middlewares/asyncHandler');
const { TooManyRequestsError } = require('../middlewares/universalErrorHandler');
const controller = require('../controllers/supportTicketController');
const { requireGuest } = require('../services/support/supportGuestService');
const supportPhotos = require('../services/support/supportFiles').multerUpload(multer, 10);

const router = express.Router();
const rateLimit = rateLimitLib.rateLimit || rateLimitLib;
const guestLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res, next) => next(new TooManyRequestsError('Too many requests. Please wait and try again', { retryAfterSeconds: 900 })),
});

router.post('/guest/start', guestLimit, asyncMiddleware(controller.guestStart));
router.post('/guest/verify', guestLimit, asyncMiddleware(controller.guestVerify));
router.get('/guest/context', guestLimit, requireGuest, asyncMiddleware(controller.guestContext));
router.post('/guest/tickets', guestLimit, requireGuest, supportPhotos.array('photos', 10), asyncMiddleware(controller.guestCreate));
router.get('/guest/tickets/:ticketId', guestLimit, requireGuest, asyncMiddleware(controller.guestGet));
router.post('/guest/tickets/:ticketId/messages', guestLimit, requireGuest, supportPhotos.array('photos', 10), asyncMiddleware(controller.guestReply));
router.get('/files/:id', asyncMiddleware(controller.file));

module.exports = router;
