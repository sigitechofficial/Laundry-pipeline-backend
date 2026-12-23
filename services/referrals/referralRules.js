'use strict';

/**
 * Refer a friend: rules with no database (docs/REFERRALS.md), so they are unit tested
 * (tests/referralRules.test.js). The database side is referralService.js.
 */

const crypto = require('crypto');

const CODE_PREFIX = 'JDC';
// No 0/O, 1/I/L: a code read out over the phone cannot be mistaken.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_BODY_LENGTH = 6;
const CODE_PATTERN = new RegExp(`^${CODE_PREFIX}[${CODE_ALPHABET}]{${CODE_BODY_LENGTH}}$`);

const LIMITS = Object.freeze({
  maxAmount: 1000, // £ off, reward
  maxMinOrder: 10000,
  minValidDays: 1,
  maxValidDays: 365,
  maxRewardsPerReferrer: 1000,
  maxRewardExpiryDays: 3650,
});

/** What a customer typed, as stored: capitals, letters and digits only ("jdc-7k2 qfa" → "JDC7K2QFA"). */
function normalizeReferralCode(raw) {
  return String(raw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function isReferralCodeShape(code) {
  return CODE_PATTERN.test(normalizeReferralCode(code));
}

function generateReferralCode(randomBytes = crypto.randomBytes) {
  const bytes = randomBytes(CODE_BODY_LENGTH);
  let body = '';
  for (let i = 0; i < CODE_BODY_LENGTH; i += 1) body += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return `${CODE_PREFIX}${body}`;
}

class SettingsError extends Error {
  constructor(message, field) {
    super(message);
    this.field = field;
  }
}

const blank = (v) => v == null || (typeof v === 'string' && v.trim() === '');

function money(value, field, label, { allowZero = false, max = LIMITS.maxAmount } = {}) {
  if (blank(value)) throw new SettingsError(`${label} is required`, field);
  const n = Number(value);
  if (!Number.isFinite(n)) throw new SettingsError(`${label} must be a number`, field);
  if (n < 0 || (!allowZero && n === 0)) throw new SettingsError(`${label} must be ${allowZero ? '0 or more' : 'more than 0'}`, field);
  if (n > max) throw new SettingsError(`${label} can be at most ${max}`, field);
  if (Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) {
    throw new SettingsError(`${label} can have at most 2 decimal places`, field);
  }
  return Math.round(n * 100) / 100;
}

function optionalMoney(value, field, label, opts) {
  if (blank(value)) return null;
  return money(value, field, label, opts);
}

function wholeNumber(value, field, label, min, max, { optional = false } = {}) {
  if (blank(value)) {
    if (optional) return null;
    throw new SettingsError(`${label} is required`, field);
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new SettingsError(`${label} must be a whole number from ${min} to ${max}`, field);
  }
  return n;
}

/**
 * The checks that send a referral to an admin before it counts (Settings → "Check before a
 * referral counts"). Older settings saved none of this: every check on.
 */
const REVIEW_CHECKS = ['same_phone', 'same_email', 'same_device', 'same_address'];

/** The checks that are on: null (older settings) = all; '' or [] = none. */
function parseReviewChecks(raw) {
  if (raw == null) return [...REVIEW_CHECKS];
  const list = Array.isArray(raw) ? raw : String(raw).split(',');
  const want = new Set(list.map((k) => String(k).trim()).filter(Boolean));
  return REVIEW_CHECKS.filter((k) => want.has(k));
}

/** Only the flags whose check is on. */
function applyReviewChecks(flags, checks) {
  const on = new Set(parseReviewChecks(checks));
  return (flags || []).filter((f) => on.has(f));
}

/**
 * Check the admin's Referral settings. Throws SettingsError (message + field).
 * @returns {{ value: object, warnings: string[] }}
 */
function validateSettings(input = {}) {
  const enabled = input.enabled === true || input.enabled === 'true' || input.enabled === 1;
  const mode = String(input.friendDiscountMode || '').trim();
  if (!['amount', 'percent'].includes(mode)) {
    throw new SettingsError('Choose how the friend saves: an amount (£) or a percentage (%)', 'friendDiscountMode');
  }
  const friendDiscountValue = mode === 'percent'
    ? money(input.friendDiscountValue, 'friendDiscountValue', "The friend's discount (%)", { max: 100 })
    : money(input.friendDiscountValue, 'friendDiscountValue', "The friend's discount (£)");
  const friendMaxDiscount = mode === 'percent'
    ? optionalMoney(input.friendMaxDiscount, 'friendMaxDiscount', 'The most a friend can save (£)')
    : null;
  const friendMinOrder = optionalMoney(input.friendMinOrder, 'friendMinOrder', 'The smallest order (£)', { allowZero: true, max: LIMITS.maxMinOrder });
  const friendValidDays = wholeNumber(input.friendValidDays, 'friendValidDays', 'Days the friend has to use the offer', LIMITS.minValidDays, LIMITS.maxValidDays);
  const rewardAmount = money(input.rewardAmount ?? 0, 'rewardAmount', "The inviter's reward (£)", { allowZero: true });
  const rewardMaxPerReferrer = wholeNumber(input.rewardMaxPerReferrer, 'rewardMaxPerReferrer', 'Most rewards one customer can earn', 1, LIMITS.maxRewardsPerReferrer, { optional: true });
  const rewardExpiryDays = wholeNumber(input.rewardExpiryDays, 'rewardExpiryDays', 'Days before the reward credit expires', 1, LIMITS.maxRewardExpiryDays, { optional: true });
  const changeNote = blank(input.changeNote) ? null : String(input.changeNote).trim().slice(0, 500);
  // Left out = keep the current checks (older admin panels do not send it).
  let reviewChecks;
  if (input.reviewChecks !== undefined && input.reviewChecks !== null) {
    const list = Array.isArray(input.reviewChecks) ? input.reviewChecks : String(input.reviewChecks).split(',');
    const unknown = list.map((k) => String(k).trim()).filter((k) => k && !REVIEW_CHECKS.includes(k));
    if (unknown.length) throw new SettingsError(`Unknown check: ${unknown.join(', ')}`, 'reviewChecks');
    reviewChecks = parseReviewChecks(list);
  }

  const warnings = [];
  if (mode === 'amount' && (friendMinOrder == null || friendMinOrder < friendDiscountValue)) {
    warnings.push(`An order under £${friendDiscountValue.toFixed(2)} only gets money off up to its own price: the rest of the offer is not kept as credit.`);
  }
  if (mode === 'percent' && friendDiscountValue >= 50 && friendMaxDiscount == null) {
    warnings.push('A large percentage with no "most a friend can save" can give a lot off a big first order.');
  }
  if (enabled && rewardAmount === 0) warnings.push('The inviter gets nothing: only the friend saves.');
  if (reviewChecks && reviewChecks.length === 0) {
    warnings.push('Review is off: a friend on the inviter\'s own phone, number, email or address gets the offer and the inviter gets the reward without an admin check.');
  }

  return {
    value: {
      enabled,
      friendDiscountMode: mode,
      friendDiscountValue,
      friendMaxDiscount,
      friendMinOrder,
      friendValidDays,
      rewardAmount,
      rewardMaxPerReferrer,
      rewardExpiryDays,
      changeNote,
      ...(reviewChecks !== undefined ? { reviewChecks } : {}),
    },
    warnings,
  };
}

const num = (v) => (v == null || v === '' ? null : Number(v));

/** The fields a friend's offer is made of: a change to any of them makes a new offer. */
function offerChanged(current, next) {
  if (!current) return true;
  return current.friendDiscountMode !== next.friendDiscountMode
    || num(current.friendDiscountValue) !== num(next.friendDiscountValue)
    || num(current.friendMaxDiscount) !== num(next.friendMaxDiscount)
    || num(current.friendMinOrder) !== num(next.friendMinOrder);
}

const fmt = (sym, n) => `${sym}${Number(n).toFixed(2).replace(/\.00$/, '')}`;

/** "£10 off your first order" / "20% off your first order (up to £15)" (+ minimum). */
function friendOfferLabel(p, sym = '£', whose = 'your') {
  if (!p) return null;
  const value = Number(p.friendDiscountValue);
  let label = p.friendDiscountMode === 'percent'
    ? `${value.toString().replace(/\.0+$/, '')}% off ${whose} first order`
    : `${fmt(sym, value)} off ${whose} first order`;
  if (num(p.friendMinOrder) > 0) label += ` of ${fmt(sym, p.friendMinOrder)} or more`;
  if (p.friendDiscountMode === 'percent' && num(p.friendMaxDiscount) != null) label += ` (up to ${fmt(sym, p.friendMaxDiscount)})`;
  return label;
}

/** Short form for the offer's name on bills: "£10 off" / "20% off". */
function friendOfferShort(p, sym = '£') {
  const value = Number(p.friendDiscountValue);
  return p.friendDiscountMode === 'percent' ? `${value.toString().replace(/\.0+$/, '')}% off` : `${fmt(sym, value)} off`;
}

function rewardLabel(p, sym = '£') {
  if (!p || !(Number(p.rewardAmount) > 0)) return null;
  return `${fmt(sym, p.rewardAmount)} credit`;
}

/** The small print shown to customers, in order. */
function offerTerms(p, sym = '£') {
  if (!p) return [];
  const terms = [
    `Your friend gets ${friendOfferLabel(p, sym, 'their')} when they sign up with your code.`,
    `They have ${p.friendValidDays} day${p.friendValidDays === 1 ? '' : 's'} from joining to place that order.`,
  ];
  const reward = rewardLabel(p, sym);
  if (reward) {
    terms.push(`You get ${reward} once their first order is delivered and paid. It is used automatically on your next order.`);
    if (num(p.rewardMaxPerReferrer)) terms.push(`You can earn this for up to ${p.rewardMaxPerReferrer} friend${Number(p.rewardMaxPerReferrer) === 1 ? '' : 's'}.`);
    if (num(p.rewardExpiryDays)) terms.push(`Reward credit expires ${p.rewardExpiryDays} days after it is added.`);
  }
  terms.push('Only for new customers. One referral code per customer, and you cannot use your own code.');
  terms.push('If other offers apply to the same order, you get the one that saves the most.');
  terms.push('If the order is refunded in full, the reward is taken back.');
  return terms;
}

// ─── Checks against misuse ────────────────────────────────────────────────────

function normalizePhone(phone) {
  const digits = String(phone ?? '').replace(/\D/g, '');
  return digits.length >= 6 ? digits.slice(-10) : '';
}

/** Same mailbox: case, a "+tag" and (Gmail) dots do not make a new address. */
function normalizeEmail(email) {
  const e = String(email ?? '').trim().toLowerCase();
  const at = e.lastIndexOf('@');
  if (at < 1) return e;
  let local = e.slice(0, at).split('+')[0];
  let domain = e.slice(at + 1);
  if (domain === 'googlemail.com') domain = 'gmail.com';
  if (domain === 'gmail.com') local = local.replace(/\./g, '');
  return `${local}@${domain}`;
}

const squash = (s) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/** Two addresses are the same home: same postcode and the same street line, or within ~30 m. */
function sameAddress(a, b) {
  if (!a || !b) return false;
  const pa = squash(a.postalcode);
  const pb = squash(b.postalcode);
  if (pa && pb && pa === pb) {
    const sa = squash(a.streetAddress).slice(0, 12);
    const sb = squash(b.streetAddress).slice(0, 12);
    if (sa && sb && sa === sb) return true;
    const apa = squash(a.apartmentNumber);
    const apb = squash(b.apartmentNumber);
    if (sa && sb && (sa.startsWith(sb) || sb.startsWith(sa)) && (!apa || !apb || apa === apb)) return true;
  }
  const la = Number(a.lat); const lo = Number(a.lng);
  const lb = Number(b.lat); const lob = Number(b.lng);
  if ([la, lo, lb, lob].every((v) => Number.isFinite(v) && v !== 0)) {
    const dLat = (la - lb) * 111320;
    const dLng = (lo - lob) * 111320 * Math.cos((la * Math.PI) / 180);
    if (Math.sqrt(dLat * dLat + dLng * dLng) <= 30) return true;
  }
  return false;
}

/** Why a referral should be checked by an admin first (empty = looks fine). */
function riskFlags({ referrer, referee, referrerDeviceIds = [], refereeDeviceIds = [] }) {
  const flags = [];
  const p1 = normalizePhone(referrer?.phoneNum);
  const p2 = normalizePhone(referee?.phoneNum);
  if (p1 && p2 && p1 === p2) flags.push('same_phone');
  const e1 = normalizeEmail(referrer?.email);
  const e2 = normalizeEmail(referee?.email);
  if (e1 && e2 && e1 === e2) flags.push('same_email');
  const mine = new Set(referrerDeviceIds.filter(Boolean).map(String));
  if (refereeDeviceIds.filter(Boolean).some((d) => mine.has(String(d)))) flags.push('same_device');
  return flags;
}

const FLAG_TEXT = {
  same_phone: 'Same phone number as the inviter',
  same_email: 'Same email as the inviter',
  same_device: 'Signed up on the inviter\'s phone',
  same_address: 'First order goes to the inviter\'s address',
};

function flagText(flag) {
  return FLAG_TEXT[flag] || flag;
}

function parseFlags(raw) {
  if (Array.isArray(raw)) return raw;
  try {
    const v = JSON.parse(raw || '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/** "Ali K." — what the inviter sees of a friend. */
function friendDisplayName(firstName, lastName) {
  const first = String(firstName ?? '').trim();
  const last = String(lastName ?? '').trim();
  if (!first && !last) return 'A friend';
  return last ? `${first || last} ${last[0].toUpperCase()}.`.trim() : first;
}

const CANCELLED = 19;
const COMPLETED = 17;
const REFUNDED = 21;

/**
 * One friend's progress, as both the inviter and the admin see it.
 * @param {object} r referral row (+ firstBookingStatusId, hasOrder)
 * @returns {{ key: string, label: string }}
 */
function friendProgress(r, now = new Date()) {
  const bookingStatus = r.firstBookingStatusId != null ? Number(r.firstBookingStatusId) : null;
  if (r.status === 'rejected') return { key: 'rejected', label: 'Not eligible' };
  if (r.rewardStatus === 'given') return { key: 'rewarded', label: 'Reward earned' };
  if (r.rewardStatus === 'reversed') return { key: 'reversed', label: 'Order refunded' };
  if (r.status === 'review' || r.rewardStatus === 'review') return { key: 'review', label: 'Being checked' };
  if (bookingStatus === REFUNDED) return { key: 'refunded', label: 'Order refunded' };
  if (bookingStatus === COMPLETED) {
    if (r.rewardStatus === 'capped') return { key: 'capped', label: 'Completed (reward limit reached)' };
    if (r.rewardStatus === 'none') return { key: 'completed', label: 'Completed' };
    return { key: 'completed', label: 'Completed, reward on its way' };
  }
  if (bookingStatus != null && bookingStatus !== CANCELLED) return { key: 'ordered', label: 'First order placed' };
  if (r.expiresAt && new Date(r.expiresAt) < now) return { key: 'expired', label: 'Offer expired' };
  return { key: 'joined', label: 'Joined, no order yet' };
}

module.exports = {
  CODE_PREFIX,
  CODE_ALPHABET,
  LIMITS,
  SettingsError,
  normalizeReferralCode,
  isReferralCodeShape,
  generateReferralCode,
  validateSettings,
  offerChanged,
  friendOfferLabel,
  friendOfferShort,
  rewardLabel,
  offerTerms,
  normalizePhone,
  normalizeEmail,
  sameAddress,
  riskFlags,
  REVIEW_CHECKS,
  parseReviewChecks,
  applyReviewChecks,
  flagText,
  parseFlags,
  friendDisplayName,
  friendProgress,
};
