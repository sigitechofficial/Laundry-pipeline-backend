'use strict';

/**
 * Website "Track your order", without signing in.
 *
 *  - The order number alone shows the progress: status, steps, timeline, booked slots.
 *    Nothing in it says who or where the customer is.
 *  - The order number + the postcode or email on the order also shows the customer's
 *    details: name, addresses, services and bill. Phone and email stay partly hidden.
 *
 * An order number is `{booking id}-{6 random digits}`. Wrong numbers are counted per IP and
 * wrong postcodes / emails per IP and per order, so neither can be guessed.
 */

const models = require('../models');
const { ValidationError, NotFoundError, TooManyRequestsError } = require('../middlewares/universalErrorHandler');
const { buildOrderTrackTimeline } = require('../utils/orderTrackTimeline');
const { resolveBookingOperationalTimeZone } = require('../utils/countryTimeZone');
const orderDetails = require('./support/supportOrderDetails');

const HOUR_S = 3600;
const MAX_UNKNOWN_ORDERS = 15;
const MAX_WRONG_PROOFS = 8;

/** The steps shown on the page. `statuses`: booking statuses that stand on that step. */
const STEPS = Object.freeze([
  { key: 'placed', label: 'Order placed', statuses: [1, 2] },
  { key: 'collection', label: 'Collection', statuses: [3, 4, 5, 6, 7] },
  { key: 'cleaning', label: 'Cleaning', statuses: [8, 9, 10, 11, 18, 20, 22, 23, 24] },
  { key: 'delivery', label: 'Delivery', statuses: [12, 13, 14, 15] },
  { key: 'delivered', label: 'Delivered', statuses: [16, 17] },
]);
const CANCELLED = 19;
const REFUNDED = 21;
/** Statuses where something went wrong or the customer has to act. */
const ATTENTION = new Set([15, 18, 19, 22, 24]);

/** Public wording of delivery / collection attempts: no reason, fee or drop-off place. */
const PUBLIC_ATTEMPT_MESSAGE = Object.freeze({
  pickup_failed: 'We could not collect your laundry.',
  delivery_failed: 'We could not deliver your laundry.',
  pickup_arrived: 'Your driver arrived to collect your laundry.',
  delivery_arrived: 'Your driver arrived to deliver your laundry.',
  pickup_unattended: 'Your laundry was collected.',
  delivery_unattended: 'Your laundry was delivered.',
});
const PUBLIC_ATTEMPT_TITLE = Object.freeze({
  pickup_unattended: 'Collected',
  delivery_unattended: 'Delivered',
});

const UK_POSTCODE = /^[A-Z]{1,2}\d[A-Z\d]?\d[A-Z]{2}$/;
const squash = (s) => String(s || '').replace(/[^a-z0-9]/gi, '').toUpperCase();
const text = (v) => (v == null ? '' : String(v).trim()) || null;

/** "#2277–831820 " → "2277-831820"; null when it is not a full order number. */
function normaliseOrderNumber(value) {
  const s = String(value || '')
    .replace(/[‐-―−]/g, '-')
    .replace(/[\s#]/g, '');
  return /^\d{1,12}-\d{4,10}$/.test(s) ? s : null;
}

function stepsFor(statusId) {
  const current = STEPS.findIndex((s) => s.statuses.includes(Number(statusId)));
  if (current < 0) return null; // cancelled, refunded, unknown
  const last = STEPS.length - 1;
  return STEPS.map((s, i) => ({
    key: s.key,
    label: s.label,
    state: i < current || (i === current && i === last) ? 'done' : i === current ? 'current' : 'next',
  }));
}

/** Does the postcode or email belong to the order? */
function proofMatches(proof, { email, addresses }) {
  const p = String(proof || '').trim();
  if (p.includes('@')) return Boolean(email) && p.toLowerCase() === String(email).trim().toLowerCase();
  const code = squash(p);
  if (code.length < 4) return false;
  return (addresses || []).filter(Boolean).some((a) => {
    if (squash(a.postalcode) && squash(a.postalcode) === code) return true;
    // Saved addresses often carry the postcode only inside the street line. Whole UK postcodes only.
    return UK_POSTCODE.test(code)
      && String(a.streetAddress || '').split(',').some((part) => {
        const words = part.trim().split(/\s+/);
        return squash(words.slice(-1)[0]) === code || squash(words.slice(-2).join('')) === code;
      });
  });
}

function maskEmail(email) {
  const [name, domain] = String(email || '').trim().split('@');
  if (!name || !domain) return null;
  return `${name.slice(0, 1)}${'•'.repeat(Math.max(3, Math.min(6, name.length - 1)))}@${domain}`;
}

function maskPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length < 4 ? null : `•••• ${digits.slice(-4)}`;
}

/**
 * Timeline for the page, newest first. `at` is the real moment (ISO): the stored date and time
 * of a status row are server time in some places and the app's time in others.
 */
function timelineFor(row, { full }) {
  const histories = (row.bookingHistories || []).map((h) => {
    const iso = new Date(h.createdAt).toISOString();
    return { ...h, date: iso.slice(0, 10), time: iso.slice(11, 19) };
  });
  const track = buildOrderTrackTimeline({ ...row, bookingHistories: histories });
  return {
    track,
    timeline: track.timeline.map((e) => {
      const at = e.date ? new Date(`${e.date}T${e.time || '00:00:00'}Z`) : null;
      const publicAttempt = !full && e.source === 'attempt';
      return {
        id: e.id,
        title: (publicAttempt && PUBLIC_ATTEMPT_TITLE[e.kind]) || e.title,
        message: publicAttempt ? PUBLIC_ATTEMPT_MESSAGE[e.kind] || null : e.message,
        at: at && !Number.isNaN(at.getTime()) ? at.toISOString() : null,
        attention: Boolean(e.isException),
      };
    }),
  };
}

// ─── limits (Redis, shared by every API process; open if Redis is down) ─────
/** Counts this try before it is checked, so tries sent at the same moment cannot slip past. */
async function take(key) {
  try {
    const redis = require('../redis/redis');
    const n = await redis.incr(key);
    if (n === 1) await redis.expire(key, HOUR_S);
    return n;
  } catch {
    return 0;
  }
}
/** The try was right: it does not count. */
async function giveBack(key) {
  try {
    await require('../redis/redis').decr(key);
  } catch { /* fail open */ }
}
const tooMany = () => new TooManyRequestsError('Too many tries. Please wait an hour and try again.', { retryAfterSeconds: HOUR_S });

async function servicesOf(bookingId) {
  const rows = await models.sequelize.query(
    `SELECT s.name, SUM(COALESCE(css.items, 0)) AS items
       FROM customerSelectedServices css JOIN services s ON s.id = css.serviceId
      WHERE css.bookingId = :id AND css.status = 1
      GROUP BY s.id, s.name ORDER BY MIN(css.id)`,
    { replacements: { id: bookingId }, type: models.sequelize.QueryTypes.SELECT }
  );
  return rows.map((r) => ({ name: text(r.name), items: Number(r.items) || 0 })).filter((r) => r.name);
}

async function part(label, fallback, fn) {
  try {
    return await fn();
  } catch (err) {
    console.error(`[track] ${label}:`, err?.message || err);
    return fallback;
  }
}

async function detailsOf(b, customer) {
  const cancelled = Number(b.bookingStatusId) === CANCELLED;
  const [addresses, services, bill, refunded] = await Promise.all([
    part('addresses', { collection: null, delivery: null }, () => orderDetails.addressesOf(b)),
    part('services', [], () => servicesOf(b.id)),
    cancelled ? null : part('bill', null, () => orderDetails.billFor(b)),
    part('refunds', 0, () => orderDetails.refundedTotal(b.id)),
  ]);
  return {
    name: text([customer?.firstName, customer?.lastName].filter(Boolean).join(' ')),
    email: maskEmail(customer?.email),
    phone: maskPhone(customer?.phoneNum),
    collectionAddress: addresses.collection,
    deliveryAddress: addresses.delivery,
    services,
    bags: Number(b.totalBags) || null,
    paymentType: text(b.paymentType),
    bill: bill
      ? { currencySymbol: bill.currencySymbol || '', total: bill.total, leftToPay: bill.leftToPay }
      : null,
    refunded: refunded > 0 ? refunded : null,
  };
}

async function trackPublicOrder({ orderNumber, postcodeOrEmail, ip }) {
  const number = normaliseOrderNumber(orderNumber);
  if (!number) {
    throw new ValidationError('Enter the full order number, for example 2277-123456. It is in your confirmation email and in the app.');
  }
  const unknownKey = `track:unknown:${ip}`;
  if ((await take(unknownKey)) > MAX_UNKNOWN_ORDERS) throw tooMany();

  const b = await models.booking.findOne({ where: { orderTrackId: number } });
  if (!b) throw new NotFoundError('We could not find this order. Please check the order number.');
  await giveBack(unknownKey);

  const proof = text(postcodeOrEmail);
  let customer = null;
  if (proof) {
    const keys = [`track:proof:ip:${ip}`, `track:proof:order:${b.id}`];
    const tries = await Promise.all(keys.map(take));
    if (tries.some((n) => n > MAX_WRONG_PROOFS)) throw tooMany();
    const [person, addresses] = await Promise.all([
      models.users.findByPk(b.customerId, { attributes: ['id', 'firstName', 'lastName', 'email', 'phoneNum'] }),
      models.addressDb.findAll({
        where: { id: [b.pickupAddresId, b.dropOffAddressId].filter(Boolean) },
        attributes: ['id', 'postalcode', 'streetAddress'],
        paranoid: false,
      }),
    ]);
    if (!person || !proofMatches(proof, { email: person.email, addresses })) {
      throw new ValidationError('This postcode or email does not match the order.');
    }
    await Promise.all(keys.map(giveBack));
    customer = person;
  }

  const [histories, attempts, status, legs, timeZone] = await Promise.all([
    models.bookingHistory.findAll({
      where: { bookingId: b.id },
      attributes: ['id', 'date', 'time', 'bookingStatusId', 'createdAt'],
      raw: true,
    }),
    models.bookingAttempt.findAll({ where: { bookingId: b.id }, raw: true }),
    models.bookingStatus.findByPk(b.bookingStatusId, { attributes: ['id', 'title', 'description'], raw: true }),
    orderDetails.legsOf(b),
    resolveBookingOperationalTimeZone(b).catch(() => null),
  ]);
  const { track, timeline } = timelineFor(
    { ...b.get({ plain: true }), bookingStatus: status, bookingHistories: histories, attempts },
    { full: Boolean(customer) }
  );
  const statusId = Number(b.bookingStatusId);
  const missedCollection = track.actionRequired?.type === 'pickup';
  return {
    orderNumber: b.orderTrackId,
    placedAt: b.createdAt,
    timeZone: timeZone || 'Europe/London',
    status: {
      id: statusId,
      title: missedCollection ? 'Collection missed' : track.currentStatus.title,
      message: track.actionRequired?.message || track.currentStatus.message,
      attention: missedCollection || ATTENTION.has(statusId),
    },
    driverOnTheWay: [4, 13].includes(statusId),
    closed: [CANCELLED, REFUNDED].includes(statusId),
    steps: stepsFor(statusId),
    collection: legs.collection,
    delivery: legs.delivery,
    timeline,
    details: customer ? await detailsOf(b, customer) : null,
  };
}

module.exports = {
  trackPublicOrder,
  normaliseOrderNumber,
  stepsFor,
  proofMatches,
  maskEmail,
  maskPhone,
  timelineFor,
};
