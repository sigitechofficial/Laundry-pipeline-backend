'use strict';

const path = require('path');
const bannerService = require('../../services/Admin/bannerService');
const ResponseHelper = require('../../utils/responseHelper');
const { StatusCodes } = require('http-status-codes');
const { ValidationError, ForbiddenError } = require('../../middlewares/universalErrorHandler');
const {
  pickBannerUpload,
  pickWebBannerUpload,
  publicPathFromMulterFile,
} = require('../../utils/bannerPayload');

const ALLOWED_EXTS = ['.jpg', '.jpeg', '.png', '.webp', '.gif'];

/** Zone staff make banners for their own zone only. */
function forOwnZone(req, payload) {
  if (req.scopedZoneId) payload.zoneIds = [Number(req.scopedZoneId)];
  return payload;
}

/** Zone staff may change a banner that is only for their zone, never a shared one. */
async function assertOwnBanner(req) {
  if (!req.scopedZoneId) return;
  const ids = await bannerService.zoneIdsOf(req.params.id);
  if (ids.length !== 1 || ids[0] !== Number(req.scopedZoneId)) {
    throw new ForbiddenError('This banner also shows in other zones, so only staff who work in all zones can change it');
  }
}

function resolveUploadedImage(req, pick = pickBannerUpload) {
  const file = pick(req);
  if (!file) return undefined;

  const ext = path.extname(file.originalname || file.filename || '').toLowerCase();
  if (!ALLOWED_EXTS.includes(ext)) {
    throw new ValidationError('Only jpg, png, webp, and gif images are allowed');
  }
  if (file.size > 5 * 1024 * 1024) {
    throw new ValidationError('Image must be 5MB or smaller');
  }

  return publicPathFromMulterFile(file);
}

function payloadFromRequest(req, { includeExistingImage = true } = {}) {
  const uploaded = resolveUploadedImage(req);
  const uploadedWeb = resolveUploadedImage(req, pickWebBannerUpload);
  const payload = { ...req.body };
  if (uploaded) {
    payload.bannerImage = uploaded;
  } else if (!includeExistingImage) {
    delete payload.bannerImage;
  }
  if (uploadedWeb) {
    payload.webImage = uploadedWeb;
  } else if (!includeExistingImage) {
    delete payload.webImage;
  }
  return payload;
}

async function createBanner(req, res) {
  const payload = forOwnZone(req, payloadFromRequest(req));
  const result = await bannerService.createBanner(payload);
  return ResponseHelper.success(res, result.message, result.data, StatusCodes.CREATED);
}

async function getAllBanners(req, res) {
  const result = await bannerService.getAllBanners(req.query);
  return ResponseHelper.success(
    res,
    result.message,
    result.data,
    StatusCodes.OK,
    result.meta || {}
  );
}

async function updateBanner(req, res) {
  await assertOwnBanner(req);
  const payload = forOwnZone(req, payloadFromRequest(req, { includeExistingImage: false }));
  const result = await bannerService.updateBanner(req.params.id, payload);
  return ResponseHelper.success(res, result.message, result.data);
}

async function deleteBanner(req, res) {
  await assertOwnBanner(req);
  const result = await bannerService.deleteBanner(req.params.id);
  return ResponseHelper.success(res, result.message, result.data || {});
}

module.exports = {
  createBanner,
  getAllBanners,
  updateBanner,
  deleteBanner,
};
