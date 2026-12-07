'use strict';

/**
 * Ticket photos: stored outside Public/ (never served as static files) and read only
 * through short-lived signed links, so only people who could open the ticket get a link.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(process.env.SUPPORT_UPLOAD_DIR || './private_uploads/support');
const LINK_TTL_SECONDS = 15 * 60;
const MAX_BYTES = 10 * 1024 * 1024;
const ALLOWED_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif']);
const MIME_BY_EXT = Object.freeze({
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
});

function ensureRoot() {
  fs.mkdirSync(ROOT, { recursive: true });
  return ROOT;
}

function secret() {
  const s = process.env.SUPPORT_FILE_SECRET || process.env.JWT_ACCESS_SECRET;
  if (!s) throw new Error('SUPPORT_FILE_SECRET or JWT_ACCESS_SECRET must be set');
  return `support-file:${s}`;
}

function sign(id, exp) {
  return crypto.createHmac('sha256', secret()).update(`${id}.${exp}`).digest('base64url').slice(0, 32);
}

/** Relative link (no host): support/files/:id?e=…&s=… — clients prefix their API base URL. */
function signedPath(id, { now = Date.now(), ttlSeconds = LINK_TTL_SECONDS } = {}) {
  const exp = Math.floor(now / 1000) + ttlSeconds;
  return `support/files/${id}?e=${exp}&s=${sign(id, exp)}`;
}

function verifySignature(id, exp, sig, { now = Date.now() } = {}) {
  const e = Number(exp);
  if (!Number.isFinite(e) || e < Math.floor(now / 1000)) return false;
  if (typeof sig !== 'string' || !sig) return false;
  const expected = sign(id, e);
  const a = Buffer.from(expected);
  const b = Buffer.from(sig);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function extOf(name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  return ALLOWED_EXTS.has(ext) ? ext : '.jpg';
}

/** Is this upload an image we accept? (apps often send application/octet-stream) */
function isAcceptedImage(file) {
  const mime = String(file?.mimetype || '').toLowerCase();
  const ext = path.extname(file?.originalname || '').toLowerCase();
  if (mime.startsWith('image/')) return true;
  return (mime === 'application/octet-stream' || !mime) && (ALLOWED_EXTS.has(ext) || !ext);
}

function storedPath(storedName) {
  const safe = path.basename(String(storedName || ''));
  return path.join(ROOT, safe);
}

function mimeFor(storedName) {
  return MIME_BY_EXT[path.extname(storedName).toLowerCase()] || 'application/octet-stream';
}

/** Multer storage for ticket photos: random names in the private folder. */
function multerStorage(multer) {
  return multer.diskStorage({
    destination: (req, file, cb) => {
      try {
        cb(null, ensureRoot());
      } catch (err) {
        cb(err);
      }
    },
    filename: (req, file, cb) => cb(null, `${crypto.randomUUID()}${extOf(file.originalname)}`),
  });
}

function multerUpload(multer, maxFiles = 10) {
  return multer({
    storage: multerStorage(multer),
    limits: { fileSize: MAX_BYTES, files: maxFiles },
    fileFilter: (req, file, cb) => {
      if (!isAcceptedImage(file)) {
        const { ValidationError } = require('../../middlewares/universalErrorHandler');
        return cb(new ValidationError('Only photos can be added (JPG, PNG or HEIC, up to 10 MB each).'));
      }
      return cb(null, true);
    },
  });
}

/** Remove uploaded files a request did not keep (validation failed after multer saved them). */
function discard(files = []) {
  for (const f of files || []) {
    try {
      if (f?.path) fs.unlinkSync(f.path);
    } catch {
      /* already gone */
    }
  }
}

module.exports = {
  ROOT,
  LINK_TTL_SECONDS,
  MAX_BYTES,
  ensureRoot,
  signedPath,
  verifySignature,
  isAcceptedImage,
  storedPath,
  mimeFor,
  multerUpload,
  discard,
};
