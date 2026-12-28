'use strict';

/**
 * Refer a friend (docs/REFERRALS.md).
 *
 * - Every customer has a code (users.referralCode, made on first use).
 * - A new customer links to a code at sign-up, from a link, or in Refer a friend. The checkout
 *   code box is for discount codes only: a friend's code typed there is turned away
 *   (checkoutRefusal) and never links. One referral per customer; never their own code.
 * - The friend's discount is a Promotions offer made by Referral settings (systemKey
 *   'referral', automatic, only for customers in segment "referral-offer:<id>", first order
 *   only). So bills, receipts, limits, cancel/refund and reports work as for any offer, and
 *   the offer a friend got is kept even when the settings change later.
 * - The inviter's reward is credit, added once the friend's first order is Completed and
 *   paid; taken back (what is unspent) if that order is refunded in full.
 * - Odd sign-ups (same phone, email, device or address as the inviter) wait for an admin.
 * - Every step is written to referral_events.
 */

const { Op, QueryTypes } = require('sequelize');
const models = require('../../models');
const {
  sequelize,
  users: User,
  customerReferral: Referral,
  referralProgram: Program,
  referralEvent: Event,
  booking: Booking,
  billingDetails: Billing,
  promotion: Promotion,
  promotionCondition: PromotionCondition,
  couponCode: CouponCode,
  deviceToken: DeviceToken,
  addressDb: Address,
} = models;
const { ValidationError, NotFoundError, ForbiddenError } = require('../../middlewares/universalErrorHandler');
const { currencySymbolOf, warmCurrencySymbols } = require('../../utils/currencySymbols');
const { bookingCurrencyCode } = require('../../utils/zoneCurrency');
const credit = require('../promotions/customerCreditService');
const rules = require('./referralRules');

const COMPLETED = 17;
const CANCELLED = 19;
const REFUNDED = 21;
const DAY_MS = 86400000;
const SYSTEM_KEY = 'referral';
const WEBSITE_URL = () => String(process.env.PUBLIC_WEBSITE_URL || 'https://www.justdrycleans.com').replace(/\/+$/, '');

const segmentFor = (promotionId) => `referral-offer:${promotionId}`;
const addDays = (date, days) => new Date(new Date(date).getTime() + days * DAY_MS);
const toNum = (v) => (v == null || v === '' ? null : Number(v));
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function fail(message, code) {
  return new ValidationError(message, { code });
}

async function logEvent({ referralId = null, programId = null, action, actorType = 'system', actorId = null, details = null }, transaction) {
  return Event.create({
    referralId,
    programId,
    action,
    actorType,
    actorId,
    details: details == null ? null : JSON.stringify(details),
  }, { transaction });
}

// ─── Settings (programs) ──────────────────────────────────────────────────────

async function getCurrentProgram(transaction) {
  return Program.findOne({ where: { isCurrent: true }, order: [['id', 'DESC']], transaction });
}

function settingsOf(p) {
  if (!p) return null;
  return {
    enabled: Boolean(p.enabled),
    friendDiscountMode: p.friendDiscountMode,
    friendDiscountValue: toNum(p.friendDiscountValue),
    friendMaxDiscount: toNum(p.friendMaxDiscount),
    friendMinOrder: toNum(p.friendMinOrder),
    friendValidDays: toNum(p.friendValidDays),
    rewardAmount: toNum(p.rewardAmount),
    rewardMaxPerReferrer: toNum(p.rewardMaxPerReferrer),
    rewardExpiryDays: toNum(p.rewardExpiryDays),
    reviewChecks: rules.parseReviewChecks(p.reviewChecks),
  };
}

function programView(p) {
  if (!p) return null;
  const sym = currencySymbolOf(p.currency) || '£';
  return {
    id: p.id,
    ...settingsOf(p),
    currency: p.currency,
    currencySymbol: sym,
    promotionId: p.promotionId,
    friendOfferLabel: rules.friendOfferLabel(p, sym),
    rewardLabel: rules.rewardLabel(p, sym),
    terms: rules.offerTerms(p, sym),
    changeNote: p.changeNote || null,
    createdBy: p.createdBy,
    createdAt: p.createdAt,
  };
}

/** A friend's offer as a Promotions offer (see the header). */
async function createReferralPromotion(value, adminId) {
  const promoAdmin = require('../Admin/promotionAdminService');
  const short = rules.friendOfferShort(value);
  let name = `Referral discount: ${short} first order`;
  for (let n = 2; await Promotion.count({ where: { name } }); n += 1) {
    name = `Referral discount: ${short} first order (${n})`;
  }
  const created = await promoAdmin.createPromotion({
    name,
    description: 'For a friend who joined with a referral code: money off their first order.',
    internalNotes: 'Made by Refer a friend > Settings. Change it there, not here.',
    benefitType: 'basket_discount',
    discountMode: value.friendDiscountMode,
    discountValue: value.friendDiscountValue,
    maxDiscountCap: value.friendDiscountMode === 'percent' ? value.friendMaxDiscount : null,
    minSubtotal: value.friendMinOrder,
    targetType: 'basket',
    zoneScopeMode: 'all',
    currency: value.currency,
    activationType: 'automatic',
    visibility: 'targeted',
    priority: 50,
    stackable: false,
    perCustomerLimit: 1,
    globalUsageLimit: null,
    conditions: [
      { conditionType: 'FIRST_ORDER', operator: 'equals', value: true },
      { conditionType: 'CUSTOMER_SEGMENT', operator: 'in', value: ['referral-offer:new'] },
    ],
  }, adminId, null);
  // The segment names the offer itself, which only has an id now.
  const segment = await PromotionCondition.findOne({ where: { promotionId: created.id, conditionType: 'CUSTOMER_SEGMENT' } });
  await segment.update({ value: [segmentFor(created.id)] });
  await promoAdmin.publishPromotion(created.id, adminId, 'Referral settings saved', null);
  await Promotion.update({ systemKey: SYSTEM_KEY }, { where: { id: created.id } });
  return Promotion.findByPk(created.id);
}

/**
 * Save Referral settings: always a new version (the old ones stay as history). A new friend
 * offer is only made when its values change; friends already linked keep theirs.
 */
async function saveSettings(input, adminId, scope = null) {
  if (scope && !scope.isPlatformAdmin && scope.roleScope === 'zone') {
    throw new ForbiddenError('Only platform admins can change the referral settings');
  }
  let parsed;
  try {
    parsed = rules.validateSettings(input);
  } catch (err) {
    if (err instanceof rules.SettingsError) throw new ValidationError(err.message, { field: err.field });
    throw err;
  }
  const { value, warnings } = parsed;
  const current = await getCurrentProgram();
  // The offer's money is in one currency (an amount off / reward of 10 means £10); zones in
  // another currency do not get it. Default: the current one, else GBP.
  const wanted = String(input?.currency ?? current?.currency ?? 'GBP').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(wanted)) throw new ValidationError('Currency must be a 3-letter code, e.g. GBP', { field: 'currency' });
  const reviewChecks = value.reviewChecks !== undefined ? value.reviewChecks : rules.parseReviewChecks(current ? current.reviewChecks : null);
  let promotionId = current?.promotionId || null;
  let currency = current?.currency || wanted;
  if (!current || !promotionId || rules.offerChanged(current, value) || wanted !== current.currency) {
    const promo = await createReferralPromotion({ ...value, currency: wanted }, adminId);
    promotionId = promo.id;
    currency = promo.currency;
  }
  const saved = await sequelize.transaction(async (t) => {
    await Program.update({ isCurrent: false }, { where: { isCurrent: true }, transaction: t });
    const row = await Program.create({
      ...value,
      reviewChecks: reviewChecks.join(','),
      isCurrent: true,
      promotionId,
      currency,
      createdBy: adminId || null,
    }, { transaction: t });
    await logEvent({
      programId: row.id,
      action: current ? 'settings_changed' : 'settings_created',
      actorType: 'admin',
      actorId: adminId || null,
      details: { before: current ? { ...settingsOf(current), currency: current.currency } : null, after: { ...settingsOf(row), currency: row.currency }, newOffer: promotionId !== (current?.promotionId || null), note: value.changeNote },
    }, t);
    return row;
  });
  await warmCurrencySymbols().catch(() => {});
  return { settings: programView(saved), warnings };
}

async function getSettings() {
  await warmCurrencySymbols().catch(() => {});
  const current = await getCurrentProgram();
  const history = await sequelize.query(
    `SELECT p.*, u.firstName AS byFirstName, u.lastName AS byLastName, u.email AS byEmail
       FROM referral_programs p LEFT JOIN users u ON u.id = p.createdBy
      ORDER BY p.id DESC LIMIT 50`,
    { type: QueryTypes.SELECT }
  );
  return {
    settings: programView(current),
    history: history.map((h) => ({
      ...programView(h),
      isCurrent: Boolean(h.isCurrent),
      by: h.createdBy ? { id: h.createdBy, name: [h.byFirstName, h.byLastName].filter(Boolean).join(' ') || null, email: h.byEmail || null } : null,
    })),
    defaults: current ? null : {
      enabled: false, friendDiscountMode: 'amount', friendDiscountValue: 10, friendMaxDiscount: null,
      friendMinOrder: 20, friendValidDays: 30, rewardAmount: 5, rewardMaxPerReferrer: 10, rewardExpiryDays: null,
      reviewChecks: [...rules.REVIEW_CHECKS],
    },
  };
}

// ─── Codes ───────────────────────────────────────────────────────────────────

/** The customer's own code, made the first time it is needed. */
async function ensureCode(userId) {
  const user = await User.findByPk(userId, { attributes: ['id', 'referralCode', 'userTypeId'] });
  if (!user) throw new NotFoundError('Customer not found');
  if (user.referralCode) return user.referralCode;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const code = rules.generateReferralCode();
    if (await CouponCode.count({ where: { code } })) continue;
    try {
      const [changed] = await User.update({ referralCode: code }, { where: { id: userId, referralCode: null } });
      if (changed) return code;
      const again = await User.findByPk(userId, { attributes: ['referralCode'] });
      if (again?.referralCode) return again.referralCode;
    } catch (err) {
      if (err?.name !== 'SequelizeUniqueConstraintError') throw err;
    }
  }
  throw new Error('Could not make a referral code');
}

/** Is this a customer's referral code? (Codes are never also Promotions codes.) */
async function isReferralCode(raw) {
  const code = rules.normalizeReferralCode(raw);
  if (!rules.isReferralCodeShape(code)) return false;
  return Boolean(await User.count({ where: { referralCode: code, userTypeId: 2 } }));
}

async function findReferrer(code) {
  return User.findOne({
    where: { referralCode: code, userTypeId: 2 },
    attributes: ['id', 'firstName', 'lastName', 'email', 'phoneNum', 'status', 'verifiedAt'],
  });
}

const activeCustomer = (u) => Boolean(u && u.status !== false && u.verifiedAt);

/** Public check for the website's invite landing: the inviter's first name and the offer. */
async function describeCode(raw) {
  const code = rules.normalizeReferralCode(raw);
  const program = await getCurrentProgram();
  if (!program?.enabled) return { valid: false, reason: 'Referral offers are not running right now.' };
  if (!rules.isReferralCodeShape(code)) return { valid: false, reason: 'This referral code is not valid.' };
  const referrer = await findReferrer(code);
  if (!activeCustomer(referrer)) return { valid: false, reason: 'This referral code is not valid.' };
  await warmCurrencySymbols().catch(() => {});
  const sym = currencySymbolOf(program.currency) || '£';
  return {
    valid: true,
    code,
    inviterFirstName: String(referrer.firstName || '').trim() || null,
    offerLabel: rules.friendOfferLabel(program, sym),
    validDays: program.friendValidDays,
  };
}

/**
 * Sign-up form: is the code usable? Throws a ValidationError a person can act on (fix the
 * code or clear the field). The link itself is made after the account exists.
 */
async function assertSignupCode(raw, { email } = {}) {
  const program = await getCurrentProgram();
  if (!program?.enabled) throw fail('Referral offers are not running right now. Clear the referral code to sign up.', 'REFERRAL_OFF');
  const code = rules.normalizeReferralCode(raw);
  if (!rules.isReferralCodeShape(code)) throw fail('This referral code is not valid. Check it or clear the field.', 'REFERRAL_INVALID');
  const referrer = await findReferrer(code);
  if (!activeCustomer(referrer)) throw fail('This referral code is not valid. Check it or clear the field.', 'REFERRAL_INVALID');
  if (email && rules.normalizeEmail(email) === rules.normalizeEmail(referrer.email)) {
    throw fail("You can't use your own referral code.", 'REFERRAL_SELF');
  }
  return code;
}

// ─── Linking a friend ─────────────────────────────────────────────────────────

async function nonCancelledOrderCount(customerId, transaction) {
  return Booking.count({ where: { customerId, bookingStatusId: { [Op.ne]: CANCELLED } }, transaction });
}

async function deviceIdsOf(userId) {
  const rows = await DeviceToken.findAll({ where: { userId }, attributes: ['deviceId'], paranoid: false });
  return [...new Set(rows.map((r) => r.deviceId).filter(Boolean))];
}

/** Why this referral needs an admin, counting only the checks that are on in Settings now. */
async function flagsFor(referrer, referee, extraDeviceId = null) {
  const checks = rules.parseReviewChecks((await getCurrentProgram())?.reviewChecks);
  if (!checks.length) return [];
  const [mine, theirs] = await Promise.all([deviceIdsOf(referrer.id), deviceIdsOf(referee.id)]);
  if (extraDeviceId) theirs.push(String(extraDeviceId));
  return rules.applyReviewChecks(rules.riskFlags({ referrer, referee, referrerDeviceIds: mine, refereeDeviceIds: theirs }), checks);
}

/**
 * Link a new customer to an inviter's code.
 * @param {{ refereeId: number, code: string, source: 'signup'|'link'|'checkout'|'app'|'website'|'admin', deviceId?: string|null, actor?: { type: string, id: number|null } }} p
 * @returns {{ referral: object, created: boolean }}
 */
async function linkReferral({ refereeId, code: raw, source, deviceId = null, actor = null }) {
  const program = await getCurrentProgram();
  if (!program?.enabled) throw fail('Referral offers are not running right now.', 'REFERRAL_OFF');
  const code = rules.normalizeReferralCode(raw);
  if (!rules.isReferralCodeShape(code)) throw fail('This referral code is not valid.', 'REFERRAL_INVALID');
  const referrer = await findReferrer(code);
  if (!activeCustomer(referrer)) throw fail('This referral code is not valid.', 'REFERRAL_INVALID');
  if (Number(referrer.id) === Number(refereeId)) throw fail("You can't use your own referral code.", 'REFERRAL_SELF');

  const referee = await User.findByPk(refereeId, {
    attributes: ['id', 'firstName', 'lastName', 'email', 'phoneNum', 'userTypeId', 'verifiedAt', 'createdAt', 'status'],
  });
  if (!referee || Number(referee.userTypeId) !== 2) throw fail('Only customer accounts can use a referral code.', 'REFERRAL_NOT_CUSTOMER');

  const existing = await Referral.findOne({ where: { refereeId } });
  if (existing?.status === 'rejected') throw fail("This referral offer can't be used on your account.", 'REFERRAL_REJECTED');
  if (existing) {
    const sameInviter = Number(existing.referrerId) === Number(referrer.id);
    if (sameInviter) return { referral: existing, created: false };
    // An unconfirmed sign-up done again may pick another code.
    if (!(existing.status === 'unverified' && source === 'signup')) {
      throw fail('You have already used a referral code.', 'REFERRAL_ALREADY_USED');
    }
  }

  if ((await nonCancelledOrderCount(refereeId)) > 0) {
    throw fail('Referral codes are only for new customers, before their first order.', 'REFERRAL_NOT_NEW');
  }
  if (source !== 'signup' && referee.createdAt) {
    const ageDays = (Date.now() - new Date(referee.createdAt).getTime()) / DAY_MS;
    if (ageDays > program.friendValidDays) {
      throw fail(`A referral code has to be added within ${program.friendValidDays} days of joining.`, 'REFERRAL_TOO_LATE');
    }
  }

  const unconfirmed = source === 'signup' && !referee.verifiedAt;
  const flags = unconfirmed ? [] : await flagsFor(referrer, referee, deviceId);
  const status = unconfirmed ? 'unverified' : flags.length ? 'review' : 'active';
  const fields = {
    referrerId: referrer.id,
    refereeId,
    programId: program.id,
    promotionId: program.promotionId,
    code,
    source,
    status,
    riskFlags: flags.length ? JSON.stringify(flags) : null,
    expiresAt: unconfirmed ? null : addDays(new Date(), program.friendValidDays),
    rewardAmount: program.rewardAmount,
    rewardStatus: 'waiting',
    signupDeviceId: deviceId ? String(deviceId).slice(0, 36) : null,
  };

  try {
    const referral = await sequelize.transaction(async (t) => {
      const row = existing
        ? await existing.update(fields, { transaction: t })
        : await Referral.create(fields, { transaction: t });
      await logEvent({
        referralId: row.id,
        programId: program.id,
        action: existing ? 'relinked' : 'linked',
        actorType: actor?.type || 'customer',
        actorId: actor?.id ?? refereeId,
        details: { source, status, flags, code },
      }, t);
      return row;
    });
    return { referral, created: true };
  } catch (err) {
    if (err?.name === 'SequelizeUniqueConstraintError') {
      throw fail('You have already used a referral code.', 'REFERRAL_ALREADY_USED');
    }
    throw err;
  }
}

/**
 * A friend's code sent with a Google / Apple sign-in: link it when the sign-in made the account,
 * and say what happened so the app / website can tell the customer. The code is optional, so
 * this never throws and never blocks the sign-in.
 * @returns {null | { code, added, status, offerLabel?, reason?, reasonCode?, message }}
 *   reasonCode: REFERRAL_INVALID / REFERRAL_SELF / REFERRAL_OFF / REFERRAL_ALREADY_USED /
 *   REFERRAL_EXISTING_ACCOUNT / … (linkReferral's codes), REFERRAL_NOT_ADDED otherwise.
 *   null = no code, or an existing account already linked to this code (nothing to say).
 */
async function signInCodeResult({ userId, code: raw, newAccount, deviceId = null }) {
  const typed = String(raw ?? '').trim();
  if (!typed || !userId) return null;
  const code = rules.normalizeReferralCode(typed) || typed;
  try {
    if (!newAccount) {
      const mine = await Referral.findOne({ where: { refereeId: userId }, attributes: ['id', 'code'] });
      if (mine && mine.code === code) return null;
      const reason = mine
        ? 'You have already used a referral code.'
        : 'You already have an account, and referral codes are added when an account is made.';
      return {
        code, added: false, status: 'not_added', reason,
        reasonCode: mine ? 'REFERRAL_ALREADY_USED' : 'REFERRAL_EXISTING_ACCOUNT',
        message: `Referral code ${code} wasn't added. ${reason} If you haven't placed an order yet, you can add a friend's code in Refer a friend.`,
      };
    }
    const { referral } = await linkReferral({ refereeId: userId, code, source: 'signup', deviceId });
    if (referral.status === 'review') {
      return {
        code, added: true, status: 'review',
        message: 'Thanks! Your referral code is being checked. The offer is ready once it is approved.',
      };
    }
    const about = await describeCode(code).catch(() => null);
    const offerLabel = about?.valid ? about.offerLabel : null;
    return {
      code, added: true, status: 'active', offerLabel,
      message: offerLabel ? `Referral code added. ${offerLabel} is ready at checkout.` : 'Referral code added. Your offer is ready at checkout.',
    };
  } catch (err) {
    const reason = err?.message || 'This referral code could not be added.';
    console.warn(`[referrals] sign-in code not linked for user ${userId}: ${reason}`);
    return {
      code, added: false, status: 'not_added', reason,
      reasonCode: err?.details?.code || 'REFERRAL_NOT_ADDED',
      message: `Referral code ${code} wasn't added. ${reason} Your account is ready, and the code is optional.`,
    };
  }
}

/** How long after a Google / Apple account is made the app may still offer the code step. */
const SIGN_IN_PROMPT_MINUTES = 30;

/**
 * After a Google / Apple sign-in: should the app / website show the optional "Got a friend's
 * code?" step? Only for an account made in the last few minutes (so the Apple phone step,
 * which signs in twice, still gets it), referrals on, no referral yet, no order yet.
 * Never throws: the sign-in must not fail on it.
 * @returns {null | { friendOffer: string|null }}
 */
async function signInPrompt(userId) {
  try {
    if (!userId) return null;
    const program = await getCurrentProgram();
    if (!program?.enabled) return null;
    const user = await User.findByPk(userId, { attributes: ['id', 'createdAt', 'userTypeId'] });
    if (!user || Number(user.userTypeId) !== 2 || !user.createdAt) return null;
    if (Date.now() - new Date(user.createdAt).getTime() > SIGN_IN_PROMPT_MINUTES * 60 * 1000) return null;
    if (await Referral.count({ where: { refereeId: userId } })) return null;
    if ((await nonCancelledOrderCount(userId)) > 0) return null;
    await warmCurrencySymbols().catch(() => {});
    const sym = currencySymbolOf(program.currency) || '£';
    return { friendOffer: rules.friendOfferLabel(program, sym) || null };
  } catch (err) {
    console.warn(`[referrals] sign-in prompt check failed for user ${userId}: ${err.message}`);
    return null;
  }
}

/** A sign-up confirmed (OTP): its referral starts now, after the checks. Never throws. */
async function activateAfterSignup(userId, deviceId = null) {
  try {
    const referral = await Referral.findOne({ where: { refereeId: userId, status: 'unverified' } });
    if (!referral) return null;
    const [referrer, referee, program] = await Promise.all([
      User.findByPk(referral.referrerId, { attributes: ['id', 'email', 'phoneNum'] }),
      User.findByPk(userId, { attributes: ['id', 'email', 'phoneNum'] }),
      Program.findByPk(referral.programId),
    ]);
    const flags = referrer && referee ? await flagsFor(referrer, referee, deviceId || referral.signupDeviceId) : [];
    const status = flags.length ? 'review' : 'active';
    await sequelize.transaction(async (t) => {
      await referral.update({
        status,
        riskFlags: flags.length ? JSON.stringify(flags) : null,
        expiresAt: addDays(new Date(), program?.friendValidDays || 30),
        signupDeviceId: referral.signupDeviceId || (deviceId ? String(deviceId).slice(0, 36) : null),
      }, { transaction: t });
      await logEvent({ referralId: referral.id, programId: referral.programId, action: 'activated', details: { status, flags } }, t);
    });
    return referral;
  } catch (err) {
    console.error(`[referrals] activate after sign-up failed for user ${userId}:`, err.message);
    return null;
  }
}

/**
 * A code typed in the checkout code box. Friend's codes are added at sign-up only (business
 * rule, Dec 2026), so the box never links anyone: it says why the code is not taken.
 * Not a referral code → null (the normal code checks run).
 * @returns {null | { code: string, errorCode: string, message: string }}
 */
async function checkoutRefusal({ customerId, code: raw }) {
  const code = rules.normalizeReferralCode(raw);
  if (!rules.isReferralCodeShape(code)) return null;
  if (!(await User.count({ where: { referralCode: code, userTypeId: 2 } }))) return null;
  const refuse = (message, errorCode) => ({ code, errorCode, message });
  const mine = customerId
    ? await Referral.findOne({ where: { refereeId: customerId }, attributes: ['id', 'code', 'status', 'expiresAt', 'referrerId'] })
    : null;
  if (!mine || mine.code !== code) {
    return refuse(
      "This is a friend's invite code. Invite codes can only be added when you sign up. This box is for discount codes.",
      'REFERRAL_SIGNUP_ONLY'
    );
  }
  if (mine.status === 'rejected') return refuse("This referral offer can't be used on your account.", 'REFERRAL_REJECTED');
  if (mine.status === 'review' || mine.status === 'unverified') {
    return refuse('Your referral is being checked. The offer is ready once it is approved.', 'REFERRAL_IN_REVIEW');
  }
  if ((await nonCancelledOrderCount(customerId)) > 0) {
    return refuse('Your referral offer was for your first order only.', 'REFERRAL_NOT_NEW');
  }
  if (mine.expiresAt && new Date(mine.expiresAt) < new Date()) {
    return refuse('Your referral offer has expired.', 'REFERRAL_EXPIRED');
  }
  return refuse(
    "Your friend's offer is already on your account. It is added by itself at checkout, no code needed.",
    'REFERRAL_ALREADY_ON_ACCOUNT'
  );
}

/**
 * Promotion segments the customer is in (services/promotions/contextBuilder.js): the friend
 * offer while it is theirs to use. `at` = when the order was placed (invoice pricing).
 */
async function referralSegments(customerId, at = new Date()) {
  if (!customerId) return [];
  try {
    const r = await Referral.findOne({ where: { refereeId: customerId, status: 'active' }, attributes: ['promotionId', 'expiresAt'] });
    if (!r?.promotionId) return [];
    if (r.expiresAt && new Date(r.expiresAt) <= new Date(at)) return [];
    return [segmentFor(r.promotionId)];
  } catch (err) {
    // Before the migration has run there is no table: no referral offers, nothing breaks.
    console.warn('[referrals] segment lookup failed:', err.message);
    return [];
  }
}

// ─── Inviter's reward ─────────────────────────────────────────────────────────

async function firstBookingOf(customerId, transaction) {
  return Booking.findOne({
    where: { customerId, bookingStatusId: { [Op.ne]: CANCELLED } },
    order: [['createdAt', 'ASC'], ['id', 'ASC']],
    attributes: ['id', 'bookingStatusId', 'pickupAddresId', 'customerId', 'orderTrackId'],
    transaction,
  });
}

async function sameAddressAsInviter(referrerId, bookingId, transaction) {
  const b = await Booking.findByPk(bookingId, { attributes: ['pickupAddresId', 'dropOffAddressId'], transaction });
  const ids = [b?.pickupAddresId, b?.dropOffAddressId].filter(Boolean);
  if (!ids.length) return false;
  const [orderAddresses, inviterAddresses] = await Promise.all([
    Address.findAll({ where: { id: ids }, paranoid: false, transaction }),
    Address.findAll({ where: { userId: referrerId }, paranoid: false, transaction }),
  ]);
  return orderAddresses.some((a) => inviterAddresses.some((x) => rules.sameAddress(a, x)));
}

function notifyReward(referrerId, friendName, amount, currency) {
  try {
    const { sendNotification } = require('../../utils/notification');
    const sym = currencySymbolOf(currency) || '';
    sendNotification(
      referrerId,
      'Referral reward added',
      `${friendName} completed their first order. ${sym}${Number(amount).toFixed(2)} credit is now yours and is used automatically on your next order.`,
      { type: 'referral_reward' }
    ).catch((err) => console.warn('[referrals] reward notification failed:', err?.message || err));
  } catch (err) {
    console.warn('[referrals] reward notification failed:', err?.message || err);
  }
}

/**
 * Give the inviter their reward for one referral. Waits (returns null) while the referral
 * or the reward is being checked; `approvedBy` = an admin approved a reward under review.
 */
async function grantReward(referralId, { bookingId = null, approvedBy = null } = {}) {
  const result = await sequelize.transaction(async (t) => {
    const r = await Referral.findByPk(referralId, { lock: t.LOCK.UPDATE, transaction: t });
    if (!r || !['waiting', 'review'].includes(r.rewardStatus)) return null;
    if (r.rewardStatus === 'review' && !approvedBy) return null;
    if (['review', 'unverified'].includes(r.status)) return null;
    const firstBookingId = bookingId || r.firstBookingId;
    const settle = async (rewardStatus, rewardNote, action, details = {}) => {
      await r.update({ rewardStatus, rewardNote, firstBookingId }, { transaction: t });
      await logEvent({ referralId: r.id, programId: r.programId, action, actorType: approvedBy ? 'admin' : 'system', actorId: approvedBy, details: { bookingId: firstBookingId, ...details } }, t);
      return { rewardStatus };
    };
    if (r.status === 'rejected') return settle('none', 'Referral was not approved', 'reward_none');
    const amount = Number(r.rewardAmount);
    if (!(amount > 0)) return settle('none', 'No reward was set when the friend joined', 'reward_none');

    // One inviter at a time, so their reward limit cannot be passed by two orders at once.
    const referrer = await User.findByPk(r.referrerId, {
      attributes: ['id', 'status', 'deletedAt'], paranoid: false, lock: t.LOCK.UPDATE, transaction: t,
    });
    if (!referrer || referrer.deletedAt || referrer.status === false) {
      return settle('none', 'The inviter account is not active', 'reward_none');
    }
    const addressCheckOn = rules.parseReviewChecks((await getCurrentProgram(t))?.reviewChecks).includes('same_address');
    if (!approvedBy && addressCheckOn && firstBookingId && (await sameAddressAsInviter(r.referrerId, firstBookingId, t))) {
      const flags = [...new Set([...rules.parseFlags(r.riskFlags), 'same_address'])];
      await r.update({ riskFlags: JSON.stringify(flags) }, { transaction: t });
      return settle('review', "The friend's order went to the inviter's address", 'reward_review');
    }
    const program = await Program.findByPk(r.programId, { transaction: t });
    const cap = toNum(program?.rewardMaxPerReferrer);
    if (cap) {
      const given = await Referral.count({ where: { referrerId: r.referrerId, rewardStatus: 'given' }, transaction: t });
      if (given >= cap) return settle('capped', `The inviter already earned ${cap} reward${cap === 1 ? '' : 's'}`, 'reward_capped');
    }
    const currency = (firstBookingId && (await bookingCurrencyCode(firstBookingId))) || program?.currency;
    const friend = await User.findByPk(r.refereeId, { attributes: ['firstName', 'lastName'], paranoid: false, transaction: t });
    const friendName = rules.friendDisplayName(friend?.firstName, friend?.lastName);
    const expiryDays = toNum(program?.rewardExpiryDays);
    const { entry } = await credit.earnReferralReward({
      customerId: r.referrerId,
      referralId: r.id,
      amount,
      currency,
      expiresAt: expiryDays ? addDays(new Date(), expiryDays) : undefined,
      description: `Referral reward: ${friendName} completed their first order`,
    }, t);
    await r.update({
      rewardStatus: 'given',
      rewardEntryId: entry?.id || null,
      rewardedAt: new Date(),
      rewardNote: approvedBy ? 'Approved by an admin' : null,
      firstBookingId,
    }, { transaction: t });
    await logEvent({
      referralId: r.id, programId: r.programId, action: 'reward_given',
      actorType: approvedBy ? 'admin' : 'system', actorId: approvedBy,
      details: { bookingId: firstBookingId, amount, currency, entryId: entry?.id || null },
    }, t);
    return { rewardStatus: 'given', amount, currency, referrerId: r.referrerId, friendName };
  });
  if (result?.rewardStatus === 'given') notifyReward(result.referrerId, result.friendName, result.amount, result.currency);
  return result;
}

/**
 * The booking reached Completed (services/Agent/postDeliveryService.js) or the sweep found
 * it. When it is a referred friend's first order and it is paid, the inviter is rewarded.
 * Never throws.
 */
async function onBookingCompleted(bookingId) {
  if (!bookingId) return null;
  try {
    const b = await Booking.findByPk(bookingId, { attributes: ['id', 'customerId', 'bookingStatusId'] });
    if (!b || Number(b.bookingStatusId) !== COMPLETED) return null;
    const r = await Referral.findOne({ where: { refereeId: b.customerId } });
    if (!r) return null;
    const first = await firstBookingOf(b.customerId);
    if (!first || Number(first.id) !== Number(b.id)) return null;
    if (!r.firstBookingId) await r.update({ firstBookingId: b.id });
    const bill = await Billing.findOne({ where: { bookingId }, attributes: ['paymentStatus'] });
    if (String(bill?.paymentStatus || '') !== 'Paid') return null; // the sweep tries again once paid
    return grantReward(r.id, { bookingId: b.id });
  } catch (err) {
    console.error(`[referrals] reward for booking ${bookingId} failed:`, err.message);
    return null;
  }
}

/** The friend's first order was refunded in full: no reward, or take back what is unspent. Never throws. */
async function onBookingRefunded(bookingId) {
  if (!bookingId) return null;
  try {
    const b = await Booking.findByPk(bookingId, { attributes: ['id', 'customerId', 'bookingStatusId'] });
    if (!b || Number(b.bookingStatusId) !== REFUNDED) return null;
    const r = await Referral.findOne({ where: { refereeId: b.customerId } });
    if (!r) return null;
    const first = await firstBookingOf(b.customerId);
    if (Number(r.firstBookingId || first?.id) !== Number(b.id)) return null;
    return sequelize.transaction(async (t) => {
      const row = await Referral.findByPk(r.id, { lock: t.LOCK.UPDATE, transaction: t });
      if (['waiting', 'review'].includes(row.rewardStatus)) {
        await row.update({ rewardStatus: 'none', rewardNote: "The friend's first order was refunded", firstBookingId: b.id }, { transaction: t });
        await logEvent({ referralId: row.id, programId: row.programId, action: 'reward_none', details: { bookingId: b.id, reason: 'refunded' } }, t);
        return { rewardStatus: 'none' };
      }
      if (row.rewardStatus !== 'given') return null;
      const friend = await User.findByPk(row.refereeId, { attributes: ['firstName', 'lastName'], paranoid: false, transaction: t });
      const { reversed, spent } = await credit.reverseLot(row.rewardEntryId, {
        reason: "Friend's first order refunded",
        description: `Referral reward taken back: ${rules.friendDisplayName(friend?.firstName, friend?.lastName)}'s first order was refunded`,
      }, t);
      const note = spent > 0
        ? `Order refunded: ${reversed.toFixed(2)} taken back, ${spent.toFixed(2)} was already spent`
        : 'Order refunded: reward taken back';
      await row.update({ rewardStatus: 'reversed', rewardReversedAt: new Date(), rewardNote: note }, { transaction: t });
      await logEvent({ referralId: row.id, programId: row.programId, action: 'reward_reversed', details: { bookingId: b.id, reversed, spent } }, t);
      return { rewardStatus: 'reversed', reversed, spent };
    });
  } catch (err) {
    console.error(`[referrals] refund of booking ${bookingId} failed:`, err.message);
    return null;
  }
}

/** Catch-up (promotionJobs): rewards a hook missed, and refunds after a reward. */
async function sweep({ limit = 200 } = {}) {
  let rewarded = 0;
  let reversed = 0;
  try {
    const due = await sequelize.query(
      `SELECT cr.id, fb.id AS bookingId
         FROM customer_referrals cr
         JOIN bookings fb ON fb.id = (
               SELECT b2.id FROM bookings b2
                WHERE b2.customerId = cr.refereeId AND b2.bookingStatusId <> :cancelled AND b2.deletedAt IS NULL
                ORDER BY b2.createdAt ASC, b2.id ASC LIMIT 1)
         JOIN billingDetails bd ON bd.bookingId = fb.id
        WHERE cr.rewardStatus = 'waiting' AND cr.status = 'active'
          AND fb.bookingStatusId = :completed AND bd.paymentStatus = 'Paid'
        LIMIT :limit`,
      { replacements: { cancelled: CANCELLED, completed: COMPLETED, limit }, type: QueryTypes.SELECT }
    );
    for (const row of due) {
      const res = await grantReward(row.id, { bookingId: row.bookingId }).catch((e) => {
        console.error(`[referrals] sweep reward ${row.id} failed:`, e.message);
        return null;
      });
      if (res?.rewardStatus === 'given') rewarded += 1;
    }
    const refunded = await sequelize.query(
      `SELECT DISTINCT b.id AS bookingId
         FROM customer_referrals cr
         JOIN bookings b ON b.id = cr.firstBookingId
        WHERE cr.rewardStatus IN ('given', 'waiting', 'review') AND b.bookingStatusId = :refunded
        LIMIT :limit`,
      { replacements: { refunded: REFUNDED, limit }, type: QueryTypes.SELECT }
    );
    for (const row of refunded) {
      const res = await onBookingRefunded(row.bookingId);
      if (res) reversed += 1;
    }
  } catch (err) {
    console.error('[referrals] sweep failed:', err.message);
  }
  return { rewarded, reversed };
}

// ─── Admin review ─────────────────────────────────────────────────────────────

/** Approve or reject what is waiting on a referral: the referral itself, else its reward. */
async function review(referralId, { decision, note } = {}, adminId) {
  if (!['approve', 'reject'].includes(decision)) throw new ValidationError('Choose approve or reject');
  const why = String(note || '').trim().slice(0, 500);
  if (decision === 'reject' && why.length < 3) throw new ValidationError('Write why it is rejected (at least 3 letters)');
  const r = await Referral.findByPk(referralId);
  if (!r) throw new NotFoundError('Referral not found');

  if (r.status === 'review') {
    const program = await Program.findByPk(r.programId);
    await sequelize.transaction(async (t) => {
      if (decision === 'approve') {
        await r.update({
          status: 'active',
          expiresAt: addDays(new Date(), program?.friendValidDays || 30),
          reviewedBy: adminId, reviewedAt: new Date(), reviewNote: why || null,
        }, { transaction: t });
      } else {
        await r.update({
          status: 'rejected',
          rewardStatus: ['waiting', 'review'].includes(r.rewardStatus) ? 'none' : r.rewardStatus,
          rewardNote: ['waiting', 'review'].includes(r.rewardStatus) ? 'Referral was not approved' : r.rewardNote,
          reviewedBy: adminId, reviewedAt: new Date(), reviewNote: why,
        }, { transaction: t });
      }
      await logEvent({ referralId: r.id, programId: r.programId, action: decision === 'approve' ? 'approved' : 'rejected', actorType: 'admin', actorId: adminId, details: { note: why || null } }, t);
    });
    // Approved after the friend's first order was already completed: reward now.
    if (decision === 'approve') {
      const first = await firstBookingOf(r.refereeId);
      if (first && Number(first.bookingStatusId) === COMPLETED) await onBookingCompleted(first.id);
    }
    return getReferral(r.id);
  }

  if (r.rewardStatus === 'review') {
    if (decision === 'approve') {
      await grantReward(r.id, { bookingId: r.firstBookingId, approvedBy: adminId });
      await r.reload();
      await r.update({ reviewedBy: adminId, reviewedAt: new Date(), reviewNote: why || null });
    } else {
      await sequelize.transaction(async (t) => {
        await r.update({ rewardStatus: 'none', rewardNote: `Not approved: ${why}`.slice(0, 255), reviewedBy: adminId, reviewedAt: new Date(), reviewNote: why }, { transaction: t });
        await logEvent({ referralId: r.id, programId: r.programId, action: 'reward_rejected', actorType: 'admin', actorId: adminId, details: { note: why } }, t);
      });
    }
    return getReferral(r.id);
  }
  throw new ValidationError('Nothing on this referral is waiting for a review.');
}

// ─── Reports ──────────────────────────────────────────────────────────────────

const FIRST_BOOKING_SQL = `COALESCE(cr.firstBookingId, (
  SELECT b2.id FROM bookings b2
   WHERE b2.customerId = cr.refereeId AND b2.bookingStatusId <> ${CANCELLED} AND b2.deletedAt IS NULL
   ORDER BY b2.createdAt ASC, b2.id ASC LIMIT 1))`;

const ROW_SELECT = `
  SELECT cr.id, cr.code, cr.source, cr.status, cr.riskFlags, cr.expiresAt, cr.createdAt, cr.programId, cr.promotionId,
         cr.rewardAmount, cr.rewardStatus, cr.rewardNote, cr.rewardedAt, cr.rewardReversedAt, cr.reviewNote, cr.reviewedAt,
         cr.referrerId, ru.firstName AS referrerFirstName, ru.lastName AS referrerLastName, ru.email AS referrerEmail,
         ru.countryCode AS referrerCountryCode, ru.phoneNum AS referrerPhone, ru.referralCode AS referrerCode,
         cr.refereeId, fu.firstName AS friendFirstName, fu.lastName AS friendLastName, fu.email AS friendEmail,
         fu.countryCode AS friendCountryCode, fu.phoneNum AS friendPhone, fu.createdAt AS friendJoinedAt,
         fb.id AS firstBookingId, fb.orderTrackId AS firstOrderTrackId, fb.bookingStatusId AS firstBookingStatusId,
         bs.title AS firstBookingStatus, fb.createdAt AS firstBookingAt, fbd.total AS firstOrderTotal, fbd.paymentStatus AS firstOrderPaymentStatus,
         (SELECT COALESCE(SUM(r.discountAmount), 0) FROM promotion_redemptions r
           WHERE r.customerId = cr.refereeId AND r.promotionId = cr.promotionId AND r.status = 'COMMITTED') AS discountGiven,
         (SELECT COUNT(*) FROM promotion_redemptions r
           WHERE r.customerId = cr.refereeId AND r.promotionId = cr.promotionId AND r.status = 'COMMITTED' AND r.discountAmount > 0) AS discountOrders,
         (SELECT COALESCE(SUM(COALESCE(r.discountAmount, r.estimatedAmount, 0)), 0) FROM promotion_redemptions r
           WHERE r.customerId = cr.refereeId AND r.promotionId = cr.promotionId AND r.status = 'RESERVED') AS discountHeld
    FROM customer_referrals cr
    JOIN users ru ON ru.id = cr.referrerId
    JOIN users fu ON fu.id = cr.refereeId
    LEFT JOIN bookings fb ON fb.id = ${FIRST_BOOKING_SQL}
    LEFT JOIN bookingStatuses bs ON bs.id = fb.bookingStatusId
    LEFT JOIN billingDetails fbd ON fbd.bookingId = fb.id`;

const phoneOf = (cc, phone) => (phone ? `${cc ? `${cc} ` : ''}${phone}` : null);

function rowView(r, now = new Date()) {
  const progress = rules.friendProgress(r, now);
  const flags = rules.parseFlags(r.riskFlags);
  return {
    id: r.id,
    code: r.code,
    source: r.source,
    status: r.status,
    progress,
    riskFlags: flags.map((f) => ({ key: f, label: rules.flagText(f) })),
    joinedAt: r.createdAt,
    expiresAt: r.expiresAt,
    referrer: {
      id: r.referrerId,
      name: [r.referrerFirstName, r.referrerLastName].filter(Boolean).join(' ') || null,
      email: r.referrerEmail || null,
      phone: phoneOf(r.referrerCountryCode, r.referrerPhone),
      code: r.referrerCode || r.code,
    },
    friend: {
      id: r.refereeId,
      name: [r.friendFirstName, r.friendLastName].filter(Boolean).join(' ') || null,
      email: r.friendEmail || null,
      phone: phoneOf(r.friendCountryCode, r.friendPhone),
      joinedAt: r.friendJoinedAt,
    },
    firstOrder: r.firstBookingId ? {
      bookingId: r.firstBookingId,
      orderTrackId: r.firstOrderTrackId || null,
      statusId: toNum(r.firstBookingStatusId),
      status: r.firstBookingStatus || null,
      placedAt: r.firstBookingAt,
      total: toNum(r.firstOrderTotal),
      paymentStatus: r.firstOrderPaymentStatus || null,
    } : null,
    discount: { given: round2(r.discountGiven), orders: Number(r.discountOrders) || 0, held: round2(r.discountHeld) },
    reward: {
      amount: round2(r.rewardAmount),
      status: r.rewardStatus,
      note: r.rewardNote || null,
      givenAt: r.rewardedAt,
      reversedAt: r.rewardReversedAt,
    },
    review: { note: r.reviewNote || null, at: r.reviewedAt },
    canReview: r.status === 'review' || r.rewardStatus === 'review',
  };
}

function listFilters({ search, status, rewardStatus, referrerId, refereeId, from, to, progress } = {}) {
  const where = ["cr.status <> 'unverified'"];
  const replacements = {};
  if (status) { where.push('cr.status = :status'); replacements.status = String(status); }
  if (rewardStatus) { where.push('cr.rewardStatus = :rewardStatus'); replacements.rewardStatus = String(rewardStatus); }
  if (referrerId) { where.push('cr.referrerId = :referrerId'); replacements.referrerId = Number(referrerId); }
  if (refereeId) { where.push('cr.refereeId = :refereeId'); replacements.refereeId = Number(refereeId); }
  if (from) { where.push('cr.createdAt >= :from'); replacements.from = new Date(`${String(from).slice(0, 10)}T00:00:00`); }
  if (to) { where.push('cr.createdAt < :to'); replacements.to = addDays(new Date(`${String(to).slice(0, 10)}T00:00:00`), 1); }
  if (progress === 'review') where.push("(cr.status = 'review' OR cr.rewardStatus = 'review')");
  if (search) {
    const s = String(search).trim();
    replacements.like = `%${s.replace(/[%_]/g, '\\$&')}%`;
    replacements.code = rules.normalizeReferralCode(s);
    where.push(`(cr.code = :code OR ru.referralCode = :code
      OR CONCAT_WS(' ', ru.firstName, ru.lastName) LIKE :like OR ru.email LIKE :like OR ru.phoneNum LIKE :like
      OR CONCAT_WS(' ', fu.firstName, fu.lastName) LIKE :like OR fu.email LIKE :like OR fu.phoneNum LIKE :like
      OR CAST(cr.referrerId AS CHAR) = :code OR CAST(cr.refereeId AS CHAR) = :code)`);
  }
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', replacements };
}

async function listReferrals(query = {}) {
  const limit = query.export ? 5000 : Math.min(200, Math.max(1, Number(query.limit) || 25));
  const page = Math.max(1, Number(query.page) || 1);
  const { sql, replacements } = listFilters(query);
  const [{ total }] = await sequelize.query(
    `SELECT COUNT(*) AS total FROM customer_referrals cr JOIN users ru ON ru.id = cr.referrerId JOIN users fu ON fu.id = cr.refereeId ${sql}`,
    { replacements, type: QueryTypes.SELECT }
  );
  const rows = await sequelize.query(
    `${ROW_SELECT} ${sql} ORDER BY cr.createdAt DESC, cr.id DESC LIMIT :limit OFFSET :offset`,
    { replacements: { ...replacements, limit, offset: (page - 1) * limit }, type: QueryTypes.SELECT }
  );
  return { total: Number(total) || 0, page, limit, rows: rows.map((r) => rowView(r)) };
}

async function getReferral(id) {
  const rows = await sequelize.query(`${ROW_SELECT} WHERE cr.id = :id`, { replacements: { id: Number(id) }, type: QueryTypes.SELECT });
  if (!rows.length) throw new NotFoundError('Referral not found');
  const events = await sequelize.query(
    `SELECT e.id, e.action, e.actorType, e.actorId, e.details, e.createdAt, u.firstName, u.lastName, u.email
       FROM referral_events e LEFT JOIN users u ON u.id = e.actorId AND e.actorType = 'admin'
      WHERE e.referralId = :id ORDER BY e.id ASC`,
    { replacements: { id: Number(id) }, type: QueryTypes.SELECT }
  );
  return {
    ...rowView(rows[0]),
    events: events.map((e) => ({
      id: e.id,
      action: e.action,
      actorType: e.actorType,
      actor: e.actorType === 'admin' && e.actorId ? { id: e.actorId, name: [e.firstName, e.lastName].filter(Boolean).join(' ') || e.email || null } : null,
      details: (() => { try { return JSON.parse(e.details || 'null'); } catch { return null; } })(),
      at: e.createdAt,
    })),
  };
}

/** Totals for the cards: one inviter (referrerId) or everyone in a date range. */
async function totals(query = {}) {
  const { sql, replacements } = listFilters(query);
  const [t] = await sequelize.query(
    `SELECT COUNT(*) AS friends,
            SUM(cr.status = 'active') AS active, SUM(cr.status = 'review') AS inReview, SUM(cr.status = 'rejected') AS rejected,
            SUM(x.firstBookingId IS NOT NULL) AS ordered,
            SUM(x.firstBookingStatusId = ${COMPLETED}) AS completed,
            COALESCE(SUM(x.discountGiven), 0) AS discountGiven,
            COALESCE(SUM(x.discountOrders), 0) AS discountOrders,
            COALESCE(SUM(x.discountHeld), 0) AS discountHeld,
            COALESCE(SUM(CASE WHEN x.firstBookingStatusId = ${COMPLETED} THEN x.firstOrderTotal END), 0) AS revenue,
            SUM(cr.rewardStatus = 'given') AS rewardsGiven,
            COALESCE(SUM(CASE WHEN cr.rewardStatus = 'given' THEN cr.rewardAmount END), 0) AS rewardAmountGiven,
            SUM(cr.rewardStatus = 'reversed') AS rewardsReversed,
            SUM(cr.rewardStatus = 'review' OR cr.status = 'review') AS waitingReview
       FROM customer_referrals cr
       JOIN users ru ON ru.id = cr.referrerId
       JOIN users fu ON fu.id = cr.refereeId
       JOIN (SELECT q.id, q.firstBookingId, q.firstBookingStatusId, q.firstOrderTotal, q.discountGiven, q.discountOrders, q.discountHeld
               FROM (${ROW_SELECT}) q) x ON x.id = cr.id
       ${sql}`,
    { replacements, type: QueryTypes.SELECT }
  );
  const n = (v) => Number(v) || 0;
  return {
    friends: n(t.friends),
    active: n(t.active),
    inReview: n(t.inReview),
    rejected: n(t.rejected),
    ordered: n(t.ordered),
    completed: n(t.completed),
    discountGiven: round2(t.discountGiven),
    discountOrders: n(t.discountOrders),
    discountHeld: round2(t.discountHeld),
    revenue: round2(t.revenue),
    rewardsGiven: n(t.rewardsGiven),
    rewardAmountGiven: round2(t.rewardAmountGiven),
    rewardsReversed: n(t.rewardsReversed),
    waitingReview: n(t.waitingReview),
  };
}

/** One row per inviter: how many friends, orders, discount and reward. */
async function listReferrers(query = {}) {
  const limit = query.export ? 5000 : Math.min(200, Math.max(1, Number(query.limit) || 25));
  const page = Math.max(1, Number(query.page) || 1);
  const { sql, replacements } = listFilters({ ...query, referrerId: null });
  const sort = {
    friends: 'friends DESC', discount: 'discountGiven DESC', rewards: 'rewardAmountGiven DESC', recent: 'lastJoinedAt DESC',
  }[query.sort] || 'friends DESC';
  const base = `
    FROM customer_referrals cr
    JOIN users ru ON ru.id = cr.referrerId
    JOIN users fu ON fu.id = cr.refereeId
    JOIN (SELECT q.id, q.firstBookingId, q.firstBookingStatusId, q.discountGiven, q.discountOrders FROM (${ROW_SELECT}) q) x ON x.id = cr.id
    ${sql}`;
  const [{ total }] = await sequelize.query(`SELECT COUNT(DISTINCT cr.referrerId) AS total ${base}`, { replacements, type: QueryTypes.SELECT });
  const rows = await sequelize.query(
    `SELECT cr.referrerId, ru.firstName, ru.lastName, ru.email, ru.countryCode, ru.phoneNum, ru.referralCode,
            COUNT(*) AS friends,
            SUM(x.firstBookingId IS NOT NULL) AS ordered,
            SUM(x.firstBookingStatusId = ${COMPLETED}) AS completed,
            COALESCE(SUM(x.discountGiven), 0) AS discountGiven,
            COALESCE(SUM(x.discountOrders), 0) AS discountOrders,
            SUM(cr.rewardStatus = 'given') AS rewardsGiven,
            COALESCE(SUM(CASE WHEN cr.rewardStatus = 'given' THEN cr.rewardAmount END), 0) AS rewardAmountGiven,
            SUM(cr.status = 'review' OR cr.rewardStatus = 'review') AS waitingReview,
            MAX(cr.createdAt) AS lastJoinedAt
       ${base}
      GROUP BY cr.referrerId, ru.firstName, ru.lastName, ru.email, ru.countryCode, ru.phoneNum, ru.referralCode
      ORDER BY ${sort}, cr.referrerId ASC
      LIMIT :limit OFFSET :offset`,
    { replacements: { ...replacements, limit, offset: (page - 1) * limit }, type: QueryTypes.SELECT }
  );
  const n = (v) => Number(v) || 0;
  return {
    total: n(total),
    page,
    limit,
    rows: rows.map((r) => ({
      referrerId: r.referrerId,
      name: [r.firstName, r.lastName].filter(Boolean).join(' ') || null,
      email: r.email || null,
      phone: phoneOf(r.countryCode, r.phoneNum),
      code: r.referralCode,
      friends: n(r.friends),
      ordered: n(r.ordered),
      completed: n(r.completed),
      discountGiven: round2(r.discountGiven),
      discountOrders: n(r.discountOrders),
      rewardsGiven: n(r.rewardsGiven),
      rewardAmountGiven: round2(r.rewardAmountGiven),
      waitingReview: n(r.waitingReview),
      lastJoinedAt: r.lastJoinedAt,
    })),
  };
}

/** Admin customer page: their code, who invited them, and everyone they invited. */
async function customerOverview(customerId) {
  const user = await User.findByPk(customerId, { attributes: ['id', 'userTypeId', 'referralCode'], paranoid: false });
  if (!user) throw new NotFoundError('Customer not found');
  const code = Number(user.userTypeId) === 2 ? await ensureCode(customerId).catch(() => user.referralCode) : null;
  const [invitedByRows, friends, summary] = await Promise.all([
    sequelize.query(`${ROW_SELECT} WHERE cr.refereeId = :id`, { replacements: { id: Number(customerId) }, type: QueryTypes.SELECT }),
    listReferrals({ referrerId: customerId, limit: 200 }),
    totals({ referrerId: customerId }),
  ]);
  return {
    code,
    invitedBy: invitedByRows.length ? rowView(invitedByRows[0]) : null,
    totals: summary,
    friends: friends.rows,
    friendsTotal: friends.total,
  };
}

// ─── Customer screens ─────────────────────────────────────────────────────────

/** GET /customer/referral: code, offer, share text, friends and what the customer earned. */
async function customerView(userId) {
  await warmCurrencySymbols().catch(() => {});
  const program = await getCurrentProgram();
  const user = await User.findByPk(userId, { attributes: ['id', 'firstName', 'createdAt', 'userTypeId'] });
  if (!user) throw new NotFoundError('Customer not found');
  const sym = currencySymbolOf(program?.currency) || '£';
  const enabled = Boolean(program?.enabled);
  const code = enabled ? await ensureCode(userId) : null;
  // Opens the app when installed (App Links / Universal Links), else the website's
  // invite page, which sends phones to the right store with the code.
  const link = code ? `${WEBSITE_URL()}/invite/${code}` : null;
  const friendOffer = enabled ? rules.friendOfferLabel(program, sym) : null;

  const [mine, friendRows, orders] = await Promise.all([
    sequelize.query(`${ROW_SELECT} WHERE cr.refereeId = :id AND cr.status <> 'unverified'`, { replacements: { id: Number(userId) }, type: QueryTypes.SELECT }),
    sequelize.query(`${ROW_SELECT} WHERE cr.referrerId = :id AND cr.status <> 'unverified' ORDER BY cr.createdAt DESC LIMIT 200`, { replacements: { id: Number(userId) }, type: QueryTypes.SELECT }),
    nonCancelledOrderCount(userId),
  ]);
  const friends = friendRows.map((r) => {
    const p = rules.friendProgress(r);
    return {
      name: rules.friendDisplayName(r.friendFirstName, r.friendLastName),
      joinedAt: r.createdAt,
      status: p.key,
      statusLabel: p.label,
      reward: r.rewardStatus === 'given' ? round2(r.rewardAmount) : 0,
    };
  });
  const earned = friendRows.filter((r) => r.rewardStatus === 'given').reduce((s, r) => s + Number(r.rewardAmount || 0), 0);
  const pending = friendRows.filter((r) => r.rewardStatus === 'waiting' && r.status === 'active' && Number(r.rewardAmount) > 0);

  let invitedBy = null;
  if (mine.length) {
    const r = mine[0];
    const own = await Program.findByPk(r.programId);
    const used = Number(r.discountGiven) > 0 || Number(r.discountHeld) > 0;
    const expired = r.expiresAt && new Date(r.expiresAt) < new Date();
    invitedBy = {
      name: String(r.referrerFirstName || '').trim() || 'A friend',
      code: r.code,
      offerLabel: own ? rules.friendOfferLabel(own, currencySymbolOf(own.currency) || sym) : null,
      expiresAt: r.expiresAt,
      status: r.status === 'review' ? 'review'
        : r.status === 'rejected' ? 'rejected'
        : used ? 'used'
        : orders > 0 ? 'ordered'
        : expired ? 'expired'
        : 'ready',
    };
  }
  const ageDays = user.createdAt ? (Date.now() - new Date(user.createdAt).getTime()) / DAY_MS : 0;
  return {
    enabled,
    code,
    link,
    shareMessage: code ? `Get ${friendOffer} at Just Dry Cleans with my code ${code}: ${link}` : null,
    friendOffer,
    reward: enabled ? rules.rewardLabel(program, sym) : null,
    rewardAmount: enabled ? toNum(program.rewardAmount) : null,
    currencySymbol: sym,
    validDays: enabled ? program.friendValidDays : null,
    maxRewards: enabled ? toNum(program.rewardMaxPerReferrer) : null,
    terms: enabled ? rules.offerTerms(program, sym) : [],
    stats: {
      friends: friends.length,
      ordered: friends.filter((f) => ['ordered', 'completed', 'rewarded', 'capped'].includes(f.status)).length,
      rewarded: friendRows.filter((r) => r.rewardStatus === 'given').length,
      earned: round2(earned),
      pendingRewards: pending.length,
    },
    friends,
    invitedBy,
    canAddCode: enabled && !mine.length && orders === 0 && ageDays <= (program?.friendValidDays || 0),
  };
}

// ─── Shop share (utils/promotionFunding.js) ──────────────────────────────────

/** The part of a booking's promotion discount that is a referral offer (the platform pays it all). */
async function referralDiscountOnBooking(bookingId) {
  if (!bookingId) return 0;
  try {
    const [row] = await sequelize.query(
      `SELECT COALESCE(SUM(ABS(a.amount)), 0) AS amount
         FROM order_adjustments a JOIN promotions p ON p.id = a.promotionId
        WHERE a.bookingId = :bookingId AND a.appliedBy = 'system' AND a.reversedAt IS NULL AND p.systemKey = :key
          AND a.adjustmentClass IN ('ITEM_PROMOTION', 'BASKET_PROMOTION', 'DELIVERY_PROMOTION')`,
      { replacements: { bookingId: Number(bookingId), key: SYSTEM_KEY }, type: QueryTypes.SELECT }
    );
    return round2(row?.amount);
  } catch (err) {
    console.warn(`[referrals] referral discount on booking ${bookingId} unknown:`, err.message);
    return 0;
  }
}

module.exports = {
  SYSTEM_KEY,
  segmentFor,
  getCurrentProgram,
  getSettings,
  saveSettings,
  ensureCode,
  isReferralCode,
  describeCode,
  signInCodeResult,
  assertSignupCode,
  linkReferral,
  activateAfterSignup,
  checkoutRefusal,
  signInPrompt,
  referralSegments,
  grantReward,
  onBookingCompleted,
  onBookingRefunded,
  sweep,
  review,
  listReferrals,
  getReferral,
  totals,
  listReferrers,
  customerOverview,
  customerView,
  referralDiscountOnBooking,
};
