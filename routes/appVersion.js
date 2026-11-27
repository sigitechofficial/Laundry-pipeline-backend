'use strict';

const express = require('express');
const router = express.Router();
const asyncMiddleware = require('../middlewares/asyncHandler');
const appReleaseController = require('../controllers/appReleaseController');

// Public (no session): the apps ask before sign-in whether to show an update prompt.
// GET /app/version?app=customer|agent&platform=android|ios&version=1.2.3
router.get('/version', asyncMiddleware(appReleaseController.versionStatus));

module.exports = router;
