'use strict';

/**
 * Website support without signing in.
 *
 * 1. start: order number + (postcode of the collection address OR the order's email).
 *    A wrong pair answers "Order not found" — it never reveals that the order exists.
 *    5 failed tries from one IP → a 1-hour wait.
 * 2. verify: the 4-digit code emailed to the order's customer (5 tries, 10 minutes).
 * 3. The verified browser gets a 60-minute token scoped to that customer and order,
 *    and can open tickets on that order (3 per hour per IP) and read/answer them.
 */

const crypto = require('crypto');
const { sign, verify } = require('jsonwebtoken');
const { Op } = require('sequelize');
const models = require('../../models');
const { UniversalHttpError, ValidationError, NotFoundError, UnauthorizedError, TooManyRequestsError, ForbiddenError } = require('../../middlewares/universalErrorHandler');

class ServiceUnavailableError extends UniversalHttpError {
  constructor(message) {
    super(message, 503);
  }
}
const { generateOtpCode } = require('../shared/otpCode');
const tickets = require('./supportTicketService');

const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_CODE_ATTEMPTS = 5;
const MAX_FAILED_LOOKUPS = 5;
const MAX_STARTS_PER_HOUR = 10;
const MAX_TICKETS_PER_HOUR = 3;
const TOKEN_TTL = '60m';
const HOUR_MS = 3600 * 1000;

function secret() {
  const s = process.env.JWT_ACCESS_SECRET;
  if (!s) throw new Error('JWT_ACCESS_SECRET is not set');
  return `support-guest:${s}`;
}

function hashCode(publicId, code) {
  return crypto.createHmac('sha256', secret()).update(`${publicId}:${code}`).digest('hex');
}

const normPostcode = (s) => String(s || '').replace(/\s+/g, '').toUpperCase();
const normEmail = (s) => String(s || '').trim().toLowerCase();

/** Small per-IP counters in Redis (shared by every API process). Fails open if Redis is down. */
async function bump(key, ttlSeconds) {
  try {
    const redis = require('../../redis/redis');
    const n = await redis.incr(key);
    if (n === 1) await redis.expire(key, ttlSeconds);
    return n;
  } catch {
    return 0;
  }
}
async function peek(key) {
  try {
    const redis = require('../../redis/redis');
    return Number(await redis.get(key)) || 0;
  } catch {
    return 0;
  }
}

async function ensureEnabled() {
  const cfg = await tickets.settings();
  if (!cfg.enabled || !cfg.guestEnabled) {
    throw new ForbiddenError('Please sign in to report a problem, or contact us by phone or email.');
  }
  return cfg;
}

async function start({ orderNumber, postcodeOrEmail, ip }) {
  await ensureEnabled();
  const failKey = `support:guest:fail:${ip}`;
  if ((await peek(failKey)) >= MAX_FAILED_LOOKUPS) {
    throw new TooManyRequestsError('Too many tries. Please wait an hour and try again.', { retryAfterSeconds: 3600 });
  }
  if ((await bump(`support:guest:start:${ip}`, 3600)) > MAX_STARTS_PER_HOUR) {
    throw new TooManyRequestsError('Too many requests. Please wait an hour and try again.', { retryAfterSeconds: 3600 });
  }
  const track = String(orderNumber || '').trim().replace(/^#/, '');
  const proof = String(postcodeOrEmail || '').trim();
  if (!track || !proof) throw new ValidationError('Enter your order number and your postcode or email.');

  const notFound = async () => {
    await bump(failKey, 3600);
    throw new NotFoundError('Order not found. Check the order number and the postcode or email on the order.');
  };

  const b = await models.booking.findOne({
    where: { orderTrackId: track },
    attributes: ['id', 'customerId', 'pickupAddresId', 'orderTrackId'],
  });
  if (!b) return notFound();
  const customer = await models.users.findByPk(b.customerId, { attributes: ['id', 'email', 'firstName'] });
  if (!customer?.email) return notFound();

  let match = false;
  if (proof.includes('@')) {
    match = normEmail(proof) === normEmail(customer.email);
  } else if (b.pickupAddresId) {
    const addr = await models.addressDb.findByPk(b.pickupAddresId, { attributes: ['postalcode'] });
    match = Boolean(addr?.postalcode) && normPostcode(addr.postalcode) === normPostcode(proof);
  }
  if (!match) return notFound();
  // One code per order per minute, so the resend button cannot flood the customer's inbox.
  if ((await bump(`support:guest:sent:${b.id}`, 60)) > 1) {
    throw new TooManyRequestsError('We just sent a code. Please wait a minute before asking for another.', { retryAfterSeconds: 60 });
  }

  const publicId = crypto.randomUUID();
  const code = generateOtpCode();
  const challenge = await models.supportGuestChallenge.create({
    publicId,
    bookingId: b.id,
    customerId: customer.id,
    email: customer.email,
    codeHash: hashCode(publicId, code),
    expiresAt: new Date(Date.now() + CODE_TTL_MS),
    ip: String(ip || '').slice(0, 64),
  });
  const sendOtp = require('../../helper/otpMail');
  try {
    await sendOtp({ type: 'SupportOTP', email: customer.email, OTP: code, userName: customer.firstName || 'there' });
  } catch (err) {
    console.warn('[support] guest code email failed:', err?.message || err);
    await challenge.destroy().catch(() => {});
    throw new ServiceUnavailableError("We couldn't send the code right now. Please try again in a few minutes, or call us.");
  }
  return { challengeId: publicId, sentTo: tickets.maskEmail(customer.email), expiresInSeconds: CODE_TTL_MS / 1000 };
}

async function verifyCode({ challengeId, code }) {
  await ensureEnabled();
  const ch = await models.supportGuestChallenge.findOne({ where: { publicId: String(challengeId || '') } });
  if (!ch || ch.verifiedAt || new Date(ch.expiresAt) < new Date()) {
    throw new ValidationError('This code has expired. Please start again.');
  }
  if (ch.attempts >= MAX_CODE_ATTEMPTS) throw new ValidationError('Too many wrong codes. Please start again.');
  const given = String(code || '').replace(/\D/g, '');
  const ok = given && crypto.timingSafeEqual(Buffer.from(hashCode(ch.publicId, given)), Buffer.from(ch.codeHash));
  if (!ok) {
    await ch.increment('attempts');
    const left = MAX_CODE_ATTEMPTS - ch.attempts - 1;
    throw new ValidationError(left > 0 ? `That code is not right. ${left} ${left === 1 ? 'try' : 'tries'} left.` : 'Too many wrong codes. Please start again.');
  }
  await ch.update({ verifiedAt: new Date() });
  const token = sign({ typ: 'support_guest', cid: ch.customerId, bid: ch.bookingId }, secret(), { expiresIn: TOKEN_TTL });
  return { token, expiresInSeconds: 3600 };
}

/** Express middleware: Bearer guest token → req.supportGuest = { customerId, bookingId }. */
function requireGuest(req, res, next) {
  try {
    const header = String(req.headers.authorization || '');
    const raw = header.startsWith('Bearer ') ? header.slice(7) : req.headers['x-support-guest-token'];
    const p = verify(String(raw || ''), secret());
    if (p?.typ !== 'support_guest' || !p.cid || !p.bid) throw new Error('bad token');
    req.supportGuest = { customerId: Number(p.cid), bookingId: Number(p.bid) };
    return next();
  } catch {
    return next(new UnauthorizedError('Your session has ended. Please verify your order again.'));
  }
}

async function context({ customerId, bookingId }) {
  const b = await tickets.ownBooking(customerId, bookingId);
  const [orders] = await Promise.all([tickets.reportableOrders(customerId, { all: true, limit: 100 })]);
  const order = orders.find((o) => o.bookingId === b.id) || { bookingId: b.id, orderTrackId: b.orderTrackId };
  const categories = await tickets.listCategories({ audience: 'customer', bookingStage: order.stage });
  const lines = await tickets.orderLines(b.id);
  const existing = await models.supportTicket.findAll({
    where: { customerId, bookingId: b.id, raisedBy: { [Op.ne]: 'shop' } },
    attributes: ['id'],
    order: [['id', 'DESC']],
  });
  const list = await tickets.listCustomerTickets(customerId, { limit: 50 });
  const ids = new Set(existing.map((e) => e.id));
  return { order, categories, lines, tickets: list.tickets.filter((t) => ids.has(t.id)) };
}

async function createTicket(guest, body, uploaded, ip) {
  if ((await peek(`support:guest:tickets:${ip}`)) >= MAX_TICKETS_PER_HOUR) {
    throw new TooManyRequestsError('You have opened several requests in the last hour. Please wait, or add to your open request.', { retryAfterSeconds: 3600 });
  }
  const result = await tickets.createCustomerTicket({
    customerId: guest.customerId,
    source: 'website',
    bookingId: guest.bookingId,
    categoryCode: body.categoryCode,
    description: body.description,
    items: parseItems(body.items),
    contactPreference: body.contactPreference,
    contactTime: body.contactTime,
    deviceInfo: body.deviceInfo,
    uploaded,
  });
  if (!result.duplicate) await bump(`support:guest:tickets:${ip}`, 3600);
  return result;
}

async function guestTicket(guest, ticketId) {
  const t = await models.supportTicket.findOne({ where: { id: Number(ticketId) || 0, customerId: guest.customerId, bookingId: guest.bookingId } });
  if (!t) throw new NotFoundError('Ticket not found');
  return tickets.getCustomerTicket(guest.customerId, t.id);
}

async function guestReply(guest, ticketId, body, uploaded) {
  const t = await models.supportTicket.findOne({ where: { id: Number(ticketId) || 0, customerId: guest.customerId, bookingId: guest.bookingId } });
  if (!t) throw new NotFoundError('Ticket not found');
  return tickets.customerReply(guest.customerId, t.id, { body: body.body, uploaded });
}

/** items arrive as JSON text in multipart forms: [{"id":12,"qty":1}] */
function parseItems(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const v = JSON.parse(raw);
      return Array.isArray(v) ? v : [];
    } catch {
      return [];
    }
  }
  return [];
}

module.exports = {
  start,
  verifyCode,
  requireGuest,
  context,
  createTicket,
  guestTicket,
  guestReply,
  parseItems,
  HOUR_MS,
};
