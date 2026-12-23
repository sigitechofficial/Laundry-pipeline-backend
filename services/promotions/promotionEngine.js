'use strict';

/**
 * Promotion Engine — main orchestrator.
 *
 * Runtime flow per master plan section 131:
 *   1. PromotionContext is built server-side (contextBuilder)
 *   2. Load candidate promotions (status=active, date-valid, zone match)
 *   3. Validate coupon codes if provided (against live promotions only)
 *   4. Built-in limits (min spend, first order, usage limits) + typed conditions
 *   5. Resolve stacking and apply benefits on one shared basket (stackingResolver)
 *   6. Return adjustments + totals (minor units are authoritative)
 */

const { customerPromotionName } = require('../../utils/promotionDisplayName');
const { Op } = require('sequelize');
const {
  promotion: Promotion,
  promotionCondition: PromotionCondition,
  promotionZoneOverride: PromotionZoneOverride,
  promotionRedemption: Redemption,
  couponCode: CouponCode,
  campaign: Campaign,
  service: Service,
  categories: Categories,
  subCategories: SubCategories,
  addOnServices: AddOnServices,
} = require('../../models');

const { evaluateConditions } = require('./conditionEvaluator');
const { benefitScope, effectiveValues, resolveDiscountMode, currencySymbol, limitBasket, bundleQuantity, holdEstimateMinor, bulkDeals, lineInDeal, includesAddOns, amountAppliesOf } = require('./benefitHandlers');
const { resolveAndApply } = require('./stackingResolver');
const { toDecimal, toMinor, fromMinor, money } = require('./moneyUtils');
const { localClock, isWithinWindow } = require('./promotionTime');
const { campaignBlock, budgetLeftMinor } = require('./campaignRules');
const { getOperationalTimeZones } = require('../../utils/countryTimeZone');
const { attachHeldBudget } = require('./campaignBudget');
const { warmCurrencySymbols } = require('../../utils/currencySymbols');

const DAY_MS = 24 * 60 * 60 * 1000;
const CUSTOMER_LEVEL_CONDITIONS = ['ZONE', 'CUSTOMER_TYPE', 'CUSTOMER_SEGMENT', 'FIRST_ORDER', 'ORDER_COUNT'];

// ─── Live checks ────────────────────────────────────────────────────────────

function zoneInScope(promo, zoneId) {
  if (promo.zoneScopeMode === 'all' || !promo.zoneScopeMode) return true;
  const ids = Array.isArray(promo.zoneIds) ? promo.zoneIds.map(Number) : [];
  const zid = Number(zoneId);
  if (promo.zoneScopeMode === 'selected') return ids.includes(zid);
  if (promo.zoneScopeMode === 'excluded') return !ids.includes(zid);
  return false;
}

/** Is the promotion redeemable right now in this zone? */
function isLive(promo, now, zoneId) {
  if (!promo || promo.status !== 'active') return false;
  if (promo.startDate && new Date(promo.startDate) > now) return false;
  if (promo.endDate && new Date(promo.endDate) < now) return false;
  return zoneId == null ? true : zoneInScope(promo, zoneId);
}

const CAMPAIGN_ATTRIBUTES = ['id', 'status', 'startDate', 'endDate', 'budgetMinor', 'usedBudgetMinor'];

/**
 * Load active promotions that could apply for a given zone and time.
 * Cheap filtering: status, dates, zone scope, and the campaign rule (campaignRules):
 * its status and days here; its budget in builtInCheck, which reports the reason.
 * @param {{ excludeBookingId?: number|null }} [opts] the booking being priced (its own holds are not "taken" budget)
 */
async function loadCandidatePromotions(zoneId, now = new Date(), { excludeBookingId = null } = {}) {
  await warmCurrencySymbols(); // labels and reasons show each promotion's currency symbol
  const rows = await Promotion.findAll({
    where: {
      status: 'active',
      [Op.and]: [
        { [Op.or]: [{ startDate: null }, { startDate: { [Op.lte]: now } }] },
        { [Op.or]: [{ endDate: null }, { endDate: { [Op.gte]: now } }] },
      ],
    },
    include: [
      { model: PromotionCondition, as: 'conditions' },
      { model: PromotionZoneOverride, as: 'zoneOverrides' },
      { model: Campaign, as: 'campaign', attributes: CAMPAIGN_ATTRIBUTES },
    ],
  });
  // Campaign days on this zone's clock (its country's IANA zone).
  const dated = rows.some((p) => p.campaign && (p.campaign.startDate || p.campaign.endDate));
  const timeZones = dated ? await getOperationalTimeZones(zoneId) : undefined;
  const live = rows.filter((p) => zoneInScope(p, zoneId) && !campaignBlock(p.campaign, now, { budget: false, timeZones }));
  return attachHeldBudget(live, { now, excludeBookingId });
}

/**
 * Statuses in which a promotion held by a booking is still honoured. Expiring, pausing or
 * archiving a promotion stops new orders only: orders that already hold it keep the offer.
 */
const HELD_HONOURED_STATUSES = ['active', 'expired', 'paused', 'archived'];

/**
 * Promotions a booking holds, loaded for invoice pricing. Honoured even if they expired,
 * were paused or archived, or their campaign was stopped, ended or ran out of budget after
 * the booking: the customer was promised it, and its budget was reserved when it was held.
 * New orders are gated by loadCandidatePromotions (campaignRules).
 */
async function loadHeldPromotions(promotionIds, zoneId) {
  if (!promotionIds.length) return [];
  await warmCurrencySymbols();
  const rows = await Promotion.findAll({
    where: { id: promotionIds, status: HELD_HONOURED_STATUSES },
    include: [
      { model: PromotionCondition, as: 'conditions' },
      { model: PromotionZoneOverride, as: 'zoneOverrides' },
      { model: Campaign, as: 'campaign', attributes: CAMPAIGN_ATTRIBUTES },
    ],
  });
  return rows.filter((p) => zoneInScope(p, zoneId));
}

/** Recurring weekday / time window, in the zone's timezone. Overnight windows supported. */
function matchesRecurringSchedule(promo, context) {
  const { day, hhmm } = localClock(context.currentTime, context.zone?.timezone);
  if (Array.isArray(promo.recurringDays) && promo.recurringDays.length) {
    if (!promo.recurringDays.map(Number).includes(day)) return false;
  }
  return isWithinWindow(hhmm, promo.recurringStartTime, promo.recurringEndTime);
}

// ─── Usage (ledger) ─────────────────────────────────────────────────────────

/** A reservation still holds an entitlement until it expires. */
function holdsEntitlement(r, now) {
  if (r.status === 'COMMITTED') return true;
  return r.status === 'RESERVED' && (!r.reservationExpiresAt || new Date(r.reservationExpiresAt) > now);
}

/** Rows held by the booking being priced are its own entitlement, not earlier usage. */
const notThisBooking = (bookingId) => (bookingId
  ? { [Op.or]: [{ bookingId: null }, { bookingId: { [Op.ne]: Number(bookingId) } }] }
  : {});

/** Map promotionId → { total, lastDay, lastWeek } for one customer. */
async function loadCustomerUsage(promotionIds, customerId, now, excludeBookingId = null) {
  const usage = new Map();
  if (!customerId || !promotionIds.length) return usage;
  const rows = await Redemption.findAll({
    where: { customerId, promotionId: promotionIds, status: { [Op.in]: ['RESERVED', 'COMMITTED'] }, ...notThisBooking(excludeBookingId) },
    attributes: ['promotionId', 'status', 'reservationExpiresAt', 'reservedAt', 'committedAt', 'createdAt'],
  });
  for (const r of rows) {
    if (!holdsEntitlement(r, now)) continue;
    const at = new Date(r.committedAt || r.reservedAt || r.createdAt).getTime();
    const u = usage.get(r.promotionId) || { total: 0, lastDay: 0, lastWeek: 0 };
    u.total += 1;
    if (now.getTime() - at < DAY_MS) u.lastDay += 1;
    if (now.getTime() - at < 7 * DAY_MS) u.lastWeek += 1;
    usage.set(r.promotionId, u);
  }
  return usage;
}

// ─── Coupon validation ──────────────────────────────────────────────────────

function couponError(code, error, message) {
  return { code, error, message };
}

/**
 * Validate coupon codes against live promotions.
 * Returns valid: Map promotionId → couponCode row, errors: [{ code, error, message }]
 */
async function validateCouponCodes(codes = [], { customerId, zoneId, now = new Date(), excludeBookingId = null } = {}) {
  const list = (Array.isArray(codes) ? codes : [codes]).map((c) => String(c ?? '').trim()).filter(Boolean);
  const errors = [];
  const valid = new Map();
  if (!list.length) return { valid, errors };

  for (const code of list) {
    // A released code (its promotion was archived) belongs to whichever promotion uses it now.
    const row = await CouponCode.findOne({
      where: { code: code.toUpperCase(), releasedAt: null },
      include: [{
        model: Promotion,
        as: 'promotion',
        include: [{ model: Campaign, as: 'campaign', attributes: CAMPAIGN_ATTRIBUTES }],
      }],
    });

    if (!row || !row.isActive) {
      errors.push(couponError(code, 'INVALID_CODE', `Coupon code "${code}" not found or inactive`));
      continue;
    }
    if (row.activationDate && new Date(row.activationDate) > now) {
      errors.push(couponError(code, 'NOT_YET_ACTIVE', `Coupon "${code}" not yet active`));
      continue;
    }
    if (row.expiryDate && new Date(row.expiryDate) < now) {
      errors.push(couponError(code, 'EXPIRED', `Coupon "${code}" has expired`));
      continue;
    }
    const promo = row.promotion;
    if (!promo || !isLive(promo, now, null)) {
      errors.push(couponError(code, 'PROMOTION_NOT_ACTIVE', `Coupon "${code}" is not available right now`));
      continue;
    }
    // Budget is judged with the other limits (builtInCheck); status and days here.
    const campaignStop = campaignBlock(promo.campaign, now, {
      budget: false,
      timeZones: promo.campaign && (promo.campaign.startDate || promo.campaign.endDate)
        ? await getOperationalTimeZones(zoneId || null)
        : undefined,
    });
    if (campaignStop) {
      errors.push(couponError(code, 'PROMOTION_NOT_ACTIVE', `Coupon "${code}": ${campaignStop.message.charAt(0).toLowerCase()}${campaignStop.message.slice(1)}`));
      continue;
    }
    if (zoneId != null && !zoneInScope(promo, zoneId)) {
      errors.push(couponError(code, 'WRONG_ZONE', `Coupon "${code}" is not valid in your area`));
      continue;
    }
    if (row.codeType === 'customer_bound' && row.customerId && Number(row.customerId) !== Number(customerId)) {
      errors.push(couponError(code, 'NOT_YOUR_CODE', 'This coupon is assigned to another customer'));
      continue;
    }

    const activeReservations = await Redemption.count({
      where: { couponCodeId: row.id, status: 'RESERVED', reservationExpiresAt: { [Op.gt]: now }, ...notThisBooking(excludeBookingId) },
    });
    if (row.usageLimit != null && row.usedCount + activeReservations >= row.usageLimit) {
      errors.push(couponError(code, 'USAGE_EXHAUSTED', `Coupon "${code}" has been fully redeemed`));
      continue;
    }
    if (row.perCustomerLimit != null && customerId) {
      const mine = await Redemption.findAll({
        where: { couponCodeId: row.id, customerId, status: { [Op.in]: ['RESERVED', 'COMMITTED'] }, ...notThisBooking(excludeBookingId) },
        attributes: ['status', 'reservationExpiresAt'],
      });
      if (mine.filter((r) => holdsEntitlement(r, now)).length >= row.perCustomerLimit) {
        errors.push(couponError(code, 'ALREADY_USED', `You have already used coupon "${code}"`));
        continue;
      }
    }

    valid.set(row.promotionId, row);
  }

  return { valid, errors };
}

// ─── Built-in rules ─────────────────────────────────────────────────────────

function reject(type, reason, code, meta) {
  return { type, pass: false, reason, ...(code ? { code } : {}), ...(meta ? { meta } : {}) };
}

/**
 * Rules that come from promotion columns rather than condition rows:
 * spend/quantity limits, first-order benefit types and usage limits.
 * @returns {object|null} failing reason, or null when all pass
 */
function builtInCheck(promo, context, zoneOverride, usage, { skipUsageLimits = false } = {}) {
  const { subtotal, itemCount, offerItemsOnly } = limitBasket(promo, context);
  const sym = currencySymbol(promo.currency);
  const { minSubtotal } = effectiveValues(promo, zoneOverride);
  if (minSubtotal != null && minSubtotal > 0 && subtotal < minSubtotal) {
    const short = fromMinor(toMinor(minSubtotal) - toMinor(subtotal));
    const where = offerItemsOnly ? ' on the items in this offer' : '';
    return reject('MINIMUM_SUBTOTAL', `Spend ${sym}${money(short)} more${where} to use this offer`, 'PROMOTION_MIN_SPEND_NOT_MET', {
      requiredMinor: toMinor(minSubtotal), currentMinor: toMinor(subtotal), currency: promo.currency,
    });
  }
  if (promo.maxSubtotal != null && toDecimal(promo.maxSubtotal) > 0 && subtotal > toDecimal(promo.maxSubtotal)) {
    const max = `${sym}${money(promo.maxSubtotal)}`;
    const reason = offerItemsOnly ? `Items in this offer above ${max} are not eligible` : `Order above ${max} is not eligible`;
    return reject('MAXIMUM_SUBTOTAL', reason, 'PROMOTION_MAX_SPEND_EXCEEDED');
  }
  if (promo.minQuantity != null && Number(promo.minQuantity) > 0 && itemCount < Number(promo.minQuantity)) {
    const from = offerItemsOnly ? ' from this offer' : '';
    return reject('MINIMUM_QUANTITY', `Add at least ${promo.minQuantity} items${from}`, 'PROMOTION_MIN_QUANTITY_NOT_MET');
  }
  // Bulk price needs one full group; judged only once the real items are known (invoice).
  // Each deal counts only its own items: the offer applies once any deal has a full group.
  if (promo.benefitType === 'bundle' && Array.isArray(context.basket?.lineItems)) {
    const deals = bulkDeals(promo, zoneOverride);
    const shortBy = deals.map((deal) => {
      const have = context.basket.lineItems
        .filter((li) => lineInDeal(promo, deal, li))
        .reduce((s, li) => s + Math.max(1, Math.round(Number(li.qty) || 1)), 0);
      return { deal, short: deal.quantity - have };
    });
    if (shortBy.length && shortBy.every((x) => x.short > 0)) {
      const { deal, short } = shortBy.reduce((a, b) => (b.short < a.short ? b : a));
      const price = `${sym}${money(deal.priceMinor / 100)}`;
      return reject('MINIMUM_QUANTITY', `Add ${short} more item${short === 1 ? '' : 's'} from this offer to get ${deal.quantity} for ${price}`, 'PROMOTION_MIN_QUANTITY_NOT_MET');
    }
  }

  const orderCount = Number(context.customer?.orderCount ?? 0);
  if (promo.benefitType === 'first_order_discount' && orderCount > 0) {
    return reject('FIRST_ORDER', 'Only for your first order', 'PROMOTION_FIRST_ORDER_ONLY');
  }
  if (promo.benefitType === 'first_x_orders_discount') {
    const firstOrders = Number(promo.benefitConfig?.firstOrders) || 1;
    if (orderCount >= firstOrders) {
      return reject('ORDER_COUNT', `Only for your first ${firstOrders} orders`, 'PROMOTION_FIRST_ORDERS_ONLY');
    }
  }

  // a booking's hold already secured its place in the limits and the campaign budget
  if (skipUsageLimits) return null;
  // Budget: a new order needs room for its expected cost (the offer on a minimum order),
  // so orders already booked always get their full offer.
  const left = promo.campaign ? budgetLeftMinor(promo.campaign) : null;
  if (left != null && (left === 0 || left < holdEstimateMinor(promo, zoneOverride, context.zone?.minOrderMinor))) {
    return reject('BUDGET', 'This offer is no longer available', 'PROMOTION_BUDGET_EXHAUSTED');
  }
  if (promo.globalUsageLimit != null && (promo.globalUsedCount || 0) + (promo.globalReservedCount || 0) >= promo.globalUsageLimit) {
    return reject('USAGE_LIMIT', 'This offer has been fully redeemed', 'PROMOTION_USAGE_EXHAUSTED');
  }
  const u = usage.get(promo.id) || { total: 0, lastDay: 0, lastWeek: 0 };
  if (promo.perCustomerLimit != null && u.total >= promo.perCustomerLimit) {
    return reject('USAGE_LIMIT', 'You have already used this offer', 'PROMOTION_PER_CUSTOMER_LIMIT');
  }
  if (promo.perDayLimit != null && u.lastDay >= promo.perDayLimit) {
    return reject('USAGE_LIMIT', 'Daily limit for this offer reached', 'PROMOTION_DAILY_LIMIT');
  }
  if (promo.perWeekLimit != null && u.lastWeek >= promo.perWeekLimit) {
    return reject('USAGE_LIMIT', 'Weekly limit for this offer reached', 'PROMOTION_WEEKLY_LIMIT');
  }
  return null;
}

// ─── Main evaluation ────────────────────────────────────────────────────────

/**
 * Evaluate all promotions for a server-built PromotionContext.
 * Money fields ending in Minor are integers (pence); the decimal twins are for display.
 */
/**
 * @param {object} context PromotionContext
 * @param {object} [held] invoice pricing of a booking's holds:
 *   promotions — the held promotions (instead of every live one);
 *   coupons — Map promotionId → { id, code } taken from the holds (codes are not re-validated);
 *   usage limits and the campaign budget are secured by the hold, so they are not counted again.
 */
async function evaluatePromotions(context, held = null) {
  const now = context.currentTime instanceof Date ? context.currentTime : new Date();
  context = { ...context, currentTime: now };
  const zoneId = context.zone?.id;
  const customerId = context.customer?.id;

  const bookingId = context.bookingId || null;
  const candidates = held ? held.promotions : await loadCandidatePromotions(zoneId, now, { excludeBookingId: bookingId });
  const { valid: couponMap, errors: couponErrors } = held
    ? { valid: held.coupons || new Map(), errors: [] }
    : await validateCouponCodes(context.couponCodes || [], { customerId, zoneId, now, excludeBookingId: bookingId });
  const usage = await loadCustomerUsage(candidates.map((p) => p.id), customerId, now, bookingId);

  const eligible = [];
  const rejected = [];
  let skippedCouponRequired = 0;

  for (const promo of candidates) {
    const zoneOverride = (promo.zoneOverrides || []).find((zo) => Number(zo.zoneId) === Number(zoneId) && zo.isActive !== false) || null;
    const coupon = couponMap.get(promo.id) || null;

    if (promo.activationType === 'coupon_required' && !coupon) {
      skippedCouponRequired += 1; // not offered without its code
      continue;
    }
    if (!benefitScope(promo.benefitType)) {
      rejected.push({ promotion: promo, coupon, reasons: [reject('UNSUPPORTED', `Benefit type ${promo.benefitType} is not available yet`, 'PROMOTION_UNSUPPORTED')] });
      continue;
    }
    if (!matchesRecurringSchedule(promo, context)) {
      rejected.push({ promotion: promo, coupon, reasons: [reject('SCHEDULE', 'Not available at this time', 'PROMOTION_OUTSIDE_SCHEDULE')] });
      continue;
    }
    const builtIn = builtInCheck(promo, context, zoneOverride, usage, { skipUsageLimits: Boolean(held) });
    if (builtIn) {
      rejected.push({ promotion: promo, coupon, reasons: [builtIn] });
      continue;
    }
    const evaluation = evaluateConditions(promo.conditions || [], context);
    if (!evaluation.eligible) {
      rejected.push({ promotion: promo, coupon, reasons: evaluation.results.filter((r) => !r.pass) });
      continue;
    }
    eligible.push({ promotion: promo, zoneOverride, coupon, pending: evaluation.pending });
  }

  const resolution = resolveAndApply(eligible, context);
  for (const r of resolution.rejected) rejected.push(r);

  const adjustments = [];
  for (const entry of resolution.applied) {
    for (const adj of entry.benefit.adjustments) {
      adjustments.push({
        ...adj,
        promotionId: entry.promotion.id,
        promotionVersionId: entry.promotion.currentVersionId || null,
        promotionName: customerPromotionName(entry.promotion),
        couponCode: entry.coupon?.code || null,
        couponCodeId: entry.coupon?.id || null,
      });
    }
  }

  const deliverySavingMinor = adjustments.filter((a) => a.lineType === 'delivery').reduce((s, a) => s - a.amountMinor, 0);
  const subtotalMinor = resolution.subtotalMinor;
  const itemSavingMinor = resolution.totalSavingMinor - deliverySavingMinor;
  const deliveryFeeMinor = toMinor(context.basket?.deliveryFee);

  const nearEligible = rejected
    .filter((r) => r.reasons.some((x) => x.code === 'PROMOTION_MIN_SPEND_NOT_MET') && r.promotion.visibility === 'public')
    .map((r) => {
      const reason = r.reasons.find((x) => x.code === 'PROMOTION_MIN_SPEND_NOT_MET');
      return { promotionId: r.promotion.id, promotionName: customerPromotionName(r.promotion), message: reason.reason, meta: reason.meta || null };
    });

  return {
    applied: resolution.applied.map((e) => ({
      promotionId: e.promotion.id,
      promotionVersionId: e.promotion.currentVersionId || null,
      promotionName: customerPromotionName(e.promotion),
      benefitType: e.promotion.benefitType,
      couponCode: e.coupon?.code || null,
      couponCodeId: e.coupon?.id || null,
      totalSaving: e.benefit.totalSaving,
      totalSavingMinor: e.benefit.totalSavingMinor,
      cashbackAmount: e.benefit.cashbackAmount,
      cashbackMinor: e.benefit.cashbackMinor,
      pending: Boolean(e.pending),
      adjustments: e.benefit.adjustments,
    })),
    rejected: rejected.map((e) => ({
      promotionId: e.promotion.id,
      promotionName: customerPromotionName(e.promotion),
      visibility: e.promotion.visibility,
      couponCode: e.coupon?.code || null,
      reasons: e.reasons,
    })),
    couponErrors,
    nearEligible,
    // The basket's currency: the zone's (contextBuilder).
    currency: context.zone?.currency,
    subtotal: fromMinor(subtotalMinor),
    subtotalMinor,
    deliveryFee: fromMinor(deliveryFeeMinor),
    deliveryFeeMinor,
    totalSaving: fromMinor(resolution.totalSavingMinor),
    totalSavingMinor: resolution.totalSavingMinor,
    deliverySaving: fromMinor(deliverySavingMinor),
    deliverySavingMinor,
    finalSubtotal: fromMinor(subtotalMinor - itemSavingMinor),
    finalSubtotalMinor: subtotalMinor - itemSavingMinor,
    cashbackAmount: fromMinor(resolution.cashbackMinor),
    cashbackMinor: resolution.cashbackMinor,
    pending: resolution.applied.some((e) => e.pending),
    adjustments,
    explainability: {
      totalCandidatesLoaded: candidates.length,
      skippedCouponRequired,
      eligibleCount: eligible.length,
      appliedCount: resolution.applied.length,
      rejectedCount: rejected.length,
      couponErrorCount: couponErrors.length,
    },
  };
}

/** Admin simulation: same engine, full explainability (including hidden promotions). */
async function simulatePromotions(context) {
  return evaluatePromotions(context);
}

/**
 * Customer-safe view of an evaluation: no hidden/targeted promotion names unless
 * the customer typed a code for it, no internal explainability.
 */
function toCustomerView(result) {
  return {
    applied: result.applied.map(({ promotionVersionId, couponCodeId, ...rest }) => ({
      ...rest,
      adjustments: rest.adjustments.map(({ meta, ...a }) => (meta ? { ...a, cashbackAmount: meta.cashbackAmount } : a)),
    })),
    rejected: result.rejected
      .filter((r) => r.visibility === 'public' || r.couponCode)
      .map((r) => ({
        promotionId: r.promotionId,
        promotionName: r.promotionName,
        couponCode: r.couponCode,
        reasons: r.reasons.map(({ code, reason, meta }) => ({ code: code || null, reason, meta: meta || null })),
      })),
    couponErrors: result.couponErrors,
    nearEligible: result.nearEligible,
    currency: result.currency,
    subtotal: result.subtotal,
    subtotalMinor: result.subtotalMinor,
    deliveryFee: result.deliveryFee,
    deliveryFeeMinor: result.deliveryFeeMinor,
    totalSaving: result.totalSaving,
    totalSavingMinor: result.totalSavingMinor,
    deliverySaving: result.deliverySaving,
    deliverySavingMinor: result.deliverySavingMinor,
    finalSubtotal: result.finalSubtotal,
    finalSubtotalMinor: result.finalSubtotalMinor,
    cashbackAmount: result.cashbackAmount,
    cashbackMinor: result.cashbackMinor,
    pending: result.pending,
  };
}

// ─── Customer offers ────────────────────────────────────────────────────────

/**
 * Offers a customer can see for a zone: public automatic promotions plus targeted
 * ones whose customer-level conditions (first order, order count, customer type…) they meet.
 * @param {object} context PromotionContext built server-side (basket may be empty)
 */
async function getCustomerOffers(context) {
  const now = context.currentTime instanceof Date ? context.currentTime : new Date();
  const candidates = await loadCandidatePromotions(context.zone?.id, now);
  const usage = await loadCustomerUsage(candidates.map((p) => p.id), context.customer?.id, now);

  const targetNames = await targetNamesByPromotion(candidates);
  const offers = [];
  for (const p of candidates) {
    if (p.activationType === 'coupon_required') continue;
    if (!['public', 'targeted'].includes(p.visibility)) continue;
    if (!benefitScope(p.benefitType)) continue;

    // Only customer-level rules — basket rules are shown as "min spend" text instead
    const customerConditions = (p.conditions || []).filter((c) => CUSTOMER_LEVEL_CONDITIONS.includes(c.conditionType));
    if (p.visibility === 'targeted' && !customerConditions.length) continue;
    if (!evaluateConditions(customerConditions, { ...context, currentTime: now }).eligible) continue;

    const limitCheck = builtInCheck(
      { ...p.get({ plain: true }), minSubtotal: null, maxSubtotal: null, minQuantity: null },
      { ...context, basket: { subtotal: 0, itemCount: 0 } },
      null,
      usage
    );
    if (limitCheck) continue;

    const zoneOverride = (p.zoneOverrides || []).find((zo) => Number(zo.zoneId) === Number(context.zone?.id)) || null;
    const values = effectiveValues(p, zoneOverride);
    offers.push({
      id: p.id,
      name: p.name,
      description: p.description,
      benefitType: p.benefitType,
      discountMode: resolveDiscountMode(p),
      discountValue: values.discountValue,
      maxDiscountCap: values.maxDiscountCap,
      minSubtotal: values.minSubtotal,
      endDate: p.endDate,
      recurring: Boolean((p.recurringDays && p.recurringDays.length) || p.recurringStartTime),
      label: buildOfferLabel(p, zoneOverride, targetNames.get(Number(p.id))),
    });
  }
  return offers;
}

/** Rules that need the real laundry items, which are only known when the shop builds the invoice. */
const BASKET_CONDITIONS = [
  'MINIMUM_SUBTOTAL', 'MAXIMUM_SUBTOTAL', 'MINIMUM_QUANTITY', 'MAXIMUM_QUANTITY',
  'SERVICE', 'CATEGORY', 'PRODUCT', 'ADDON',
];

/**
 * Booking-time conditions only. Basket rules wait for the invoice; an ANY group that
 * contains a basket rule waits too, since that rule may still pass once items are known.
 */
function bookingStageConditions(conditions = []) {
  const all = conditions.filter((c) => c.logicGroup !== 'ANY');
  const any = conditions.filter((c) => c.logicGroup === 'ANY');
  const deferAny = any.some((c) => BASKET_CONDITIONS.includes(c.conditionType));
  return [...all.filter((c) => !BASKET_CONDITIONS.includes(c.conditionType)), ...(deferAny ? [] : any)];
}

/**
 * Which promotions a booking may hold, judged on what is known when it is placed:
 * zone, customer, schedule, booking-time conditions, usage limits and budget, plus the
 * code the customer entered. Spend/item rules and the money are decided at invoice.
 * Cashback is held like a discount and credited after delivery (customerCreditService).
 *
 * @returns {{ eligible: Array<{ promotion, coupon }>, rejected: Array<{ promotion, coupon, reasons }>, couponErrors }}
 */
async function evaluateBookingEligibility(context) {
  const now = context.currentTime instanceof Date ? context.currentTime : new Date();
  context = { ...context, currentTime: now };
  const zoneId = context.zone?.id;
  const customerId = context.customer?.id;

  const bookingId = context.bookingId || null;
  const candidates = await loadCandidatePromotions(zoneId, now, { excludeBookingId: bookingId });
  const { valid: couponMap, errors: couponErrors } = await validateCouponCodes(context.couponCodes || [], { customerId, zoneId, now, excludeBookingId: bookingId });
  const usage = await loadCustomerUsage(candidates.map((p) => p.id), customerId, now, bookingId);

  const eligible = [];
  const rejected = [];
  for (const promo of candidates) {
    const coupon = couponMap.get(promo.id) || null;
    if (promo.activationType === 'coupon_required' && !coupon) continue;
    const scope = benefitScope(promo.benefitType);
    if (!scope) {
      rejected.push({ promotion: promo, coupon, reasons: [reject('UNSUPPORTED', 'This offer is not available yet', 'PROMOTION_UNSUPPORTED')] });
      continue;
    }
    if (!matchesRecurringSchedule(promo, context)) {
      rejected.push({ promotion: promo, coupon, reasons: [reject('SCHEDULE', 'Not available at this time', 'PROMOTION_OUTSIDE_SCHEDULE')] });
      continue;
    }
    const limits = builtInCheck(
      { ...promo.get({ plain: true }), campaign: promo.campaign, minSubtotal: null, maxSubtotal: null, minQuantity: null },
      { ...context, basket: { subtotal: 0, itemCount: 0 } },
      null,
      usage
    );
    if (limits) {
      rejected.push({ promotion: promo, coupon, reasons: [limits] });
      continue;
    }
    const evaluation = evaluateConditions(bookingStageConditions(promo.conditions || []), context);
    if (!evaluation.eligible) {
      rejected.push({ promotion: promo, coupon, reasons: evaluation.results.filter((r) => !r.pass) });
      continue;
    }
    eligible.push({ promotion: promo, coupon });
  }
  return { eligible, rejected, couponErrors };
}

/** Catalog kind a service / category / item promotion is priced against, or null. */
function targetKind(promo) {
  if (promo.benefitType === 'category_discount') return 'category';
  if (promo.benefitType === 'service_discount') return 'service';
  if (promo.benefitType === 'item_discount' || promo.benefitType === 'bundle') {
    if (['service', 'category', 'subCategory', 'addon'].includes(promo.targetType)) return promo.targetType;
  }
  return null;
}

const TARGET_MODELS = {
  service: Service,
  category: Categories,
  subCategory: SubCategories,
  addon: AddOnServices,
};

/**
 * promotionId → catalog names the offer applies to, in the order the ids were saved.
 * Missing rows are skipped; a failed lookup leaves the generic label in place.
 */
async function targetNamesByPromotion(promos) {
  await warmCurrencySymbols(); // callers build offer labels next
  const out = new Map();
  const idsByKind = { service: new Set(), category: new Set(), subCategory: new Set(), addon: new Set() };
  for (const promo of promos || []) {
    const kind = targetKind(promo);
    if (!kind) continue;
    for (const id of Array.isArray(promo.targetIds) ? promo.targetIds : []) {
      const n = Number(id);
      if (Number.isInteger(n) && n > 0) idsByKind[kind].add(n);
    }
  }
  const maps = {};
  await Promise.all(Object.entries(TARGET_MODELS).map(async ([kind, Model]) => {
    const ids = [...idsByKind[kind]];
    maps[kind] = new Map();
    if (!ids.length || !Model) return;
    const rows = await Model.findAll({ where: { id: ids }, attributes: ['id', 'name'] });
    for (const row of rows) maps[kind].set(Number(row.id), row.name);
  }));
  // "Only if the order includes…" rules (ALL group): names of the items / services they need.
  const REQUIRED_KIND = { PRODUCT: 'subCategory', SERVICE: 'service', CATEGORY: 'category', ADDON: 'addon' };
  const requiredOf = (promo) => (promo.conditions || [])
    .filter((c) => REQUIRED_KIND[c.conditionType] && c.logicGroup !== 'ANY' && c.operator !== 'not_in')
    .map((c) => {
      let v = c.value;
      if (typeof v === 'string') { try { v = JSON.parse(v); } catch { v = []; } }
      return { kind: REQUIRED_KIND[c.conditionType], ids: (Array.isArray(v) ? v : []).map(Number).filter((n) => n > 0) };
    });
  const requiredIds = { service: new Set(), category: new Set(), subCategory: new Set(), addon: new Set() };
  for (const promo of promos || []) for (const r of requiredOf(promo)) r.ids.forEach((id) => requiredIds[r.kind].add(id));
  const requiredNames = {};
  await Promise.all(Object.entries(TARGET_MODELS).map(async ([kind, Model]) => {
    requiredNames[kind] = new Map(maps[kind] || []);
    const ids = [...requiredIds[kind]].filter((id) => !requiredNames[kind].has(id));
    if (!ids.length || !Model) return;
    const rows = await Model.findAll({ where: { id: ids }, attributes: ['id', 'name'] });
    for (const row of rows) requiredNames[kind].set(Number(row.id), row.name);
  }));
  for (const promo of promos || []) {
    const names = requiredOf(promo).flatMap((r) => r.ids.map((id) => requiredNames[r.kind].get(id)).filter(Boolean));
    if (names.length) promo.requiredItemNames = names;
  }

  // Bulk deals that name services: their service names, for the offer label.
  const dealServiceIds = new Set();
  for (const promo of promos || []) {
    if (promo.benefitType !== 'bundle') continue;
    for (const d of bulkDeals(promo)) for (const id of d.serviceIds || []) dealServiceIds.add(id);
  }
  const serviceNames = new Map(maps.service || []);
  const missing = [...dealServiceIds].filter((id) => !serviceNames.has(id));
  if (missing.length && Service) {
    const rows = await Service.findAll({ where: { id: missing }, attributes: ['id', 'name'] });
    for (const row of rows) serviceNames.set(Number(row.id), row.name);
  }
  for (const promo of promos || []) {
    if (promo.benefitType === 'bundle' && dealServiceIds.size) promo.dealServiceNames = serviceNames;
  }
  for (const promo of promos || []) {
    const kind = targetKind(promo);
    if (!kind || promo.id == null) continue;
    const names = (Array.isArray(promo.targetIds) ? promo.targetIds : [])
      .map((id) => maps[kind].get(Number(id)))
      .filter(Boolean);
    out.set(Number(promo.id), names);
  }
  return out;
}

/** Basket rules: met only by the real items, so they are judged at invoice. */
const REQUIRED_ITEM_RULES = ['PRODUCT', 'SERVICE', 'CATEGORY', 'ADDON'];

function nameList(names) {
  const clean = (names || []).map((n) => String(n).trim()).filter(Boolean);
  if (!clean.length) return null;
  if (clean.length <= 3) return clean.join(', ');
  return `${clean.slice(0, 3).join(', ')} +${clean.length - 3}`;
}

/** What the saving is taken off, in customer words. Names when we have them. */
function offerSubject(promo, targetNames) {
  const named = nameList(targetNames);
  if (promo.benefitType === 'category_discount' || promo.targetType === 'category') return named || 'selected categories';
  if (promo.benefitType === 'service_discount' || promo.targetType === 'service') return named || 'selected services';
  if (promo.targetType === 'addon') return named || 'selected add-ons';
  if (promo.targetType === 'all') return 'all items';
  return named || 'selected items';
}

/**
 * The offer in customer words. An offer that needs certain items in the order says so
 * ("… when your order includes Duvet"), from requiredItemNames (targetNamesByPromotion).
 */
function buildOfferLabel(promo, zoneOverride = null, targetNames = null) {
  const core = offerLabelCore(promo, zoneOverride, targetNames);
  const needs = nameList(promo.requiredItemNames);
  return needs ? `${core} when your order includes ${needs}` : core;
}

function offerLabelCore(promo, zoneOverride = null, targetNames = null) {
  const { discountValue, maxDiscountCap, minSubtotal, currency } = effectiveValues(promo, zoneOverride);
  const sym = currencySymbol(currency);
  const mode = resolveDiscountMode(promo);
  const value = mode === 'percent' ? `${discountValue}%` : `${sym}${money(discountValue)}`;
  const cap = mode === 'percent' && maxDiscountCap ? ` (up to ${sym}${money(maxDiscountCap)})` : '';
  const min = minSubtotal ? ` on laundry over ${sym}${money(minSubtotal)}` : '';
  const subject = offerSubject(promo, targetNames);
  const amountCap = maxDiscountCap ? ` (up to ${sym}${money(maxDiscountCap)} in total)` : '';
  const onCategoryOrService = promo.benefitType === 'category_discount' || promo.benefitType === 'service_discount'
    || promo.targetType === 'category' || promo.targetType === 'service';
  switch (promo.benefitType) {
    case 'percentage_discount':
    case 'fixed_amount_discount':
    case 'basket_discount':
      return `${value} OFF${cap}${min}`;
    case 'first_order_discount':
      return `${value} OFF your first order${cap}`;
    case 'first_x_orders_discount':
      return `${value} OFF your first ${Number(promo.benefitConfig?.firstOrders) || 1} orders${cap}`;
    case 'item_discount':
    case 'category_discount':
    case 'service_discount': {
      // "(add-ons included)" when the garments' add-ons are discounted too ("all items" says nothing).
      const addOns = includesAddOns(promo) && promo.targetType !== 'all' ? ' (add-ons included)' : '';
      if (mode === 'percent') return `${value} OFF ${subject}${addOns}${cap}`;
      // £X once, shared by the matching items: "£20 OFF Dry Clean items".
      if (amountAppliesOf(promo) === 'once') {
        return `${value} OFF ${promo.targetType === 'all' ? 'your items' : subject}${addOns}${amountCap}`;
      }
      if (onCategoryOrService) return `${value} OFF each item in ${subject}${addOns}${amountCap}`;
      if (promo.targetType === 'all') return `${value} OFF each item${amountCap}`;
      return targetNames?.length ? `${value} OFF each ${subject}${addOns}${amountCap}` : `${value} OFF each selected item${addOns}${amountCap}`;
    }
    case 'bundle': {
      const capText = maxDiscountCap ? ` (up to ${sym}${money(maxDiscountCap)} off in total)` : '';
      const deals = bulkDeals(promo, zoneOverride);
      if (deals.length > 1 || (deals[0] && deals[0].itemIds)) {
        // Several deals: name each one's items. targetNames follow targetIds (all deal items).
        const ids = (Array.isArray(promo.targetIds) ? promo.targetIds : []).map(Number);
        const nameOf = targetNames && targetNames.length === ids.length
          ? new Map(ids.map((id, i) => [id, targetNames[i]])) : null;
        const parts = deals.map((d) => {
          const names = nameOf ? nameList(d.itemIds.map((id) => nameOf.get(id)).filter(Boolean)) : '';
          const services = d.serviceIds && promo.dealServiceNames
            ? d.serviceIds.map((id) => promo.dealServiceNames.get(id)).filter(Boolean).join(' or ') : '';
          return `${d.quantity}${names ? ` ${names}` : ''}${services ? ` (${services})` : ''} for ${sym}${money(d.priceMinor / 100)}`;
        });
        return `${parts.join(' · ')}${capText}`;
      }
      return `${bundleQuantity(promo)} for ${sym}${money(discountValue)} on ${subject}${capText}`;
    }
    case 'fixed_price':
      return `Special price ${sym}${money(discountValue)}`;
    case 'free_delivery':
      return `Free Delivery${min}`;
    case 'delivery_discount':
      return `${sym}${money(discountValue)} off delivery${min}`;
    case 'cashback':
      return `${value} cashback${cap}${min}`;
    default:
      return promo.name;
  }
}

module.exports = {
  REQUIRED_ITEM_RULES,
  evaluatePromotions,
  simulatePromotions,
  toCustomerView,
  getCustomerOffers,
  loadCandidatePromotions,
  validateCouponCodes,
  buildOfferLabel,
  isLive,
  zoneInScope,
  holdsEntitlement,
  builtInCheck,
  evaluateBookingEligibility,
  bookingStageConditions,
  BASKET_CONDITIONS,
  loadHeldPromotions,
  targetNamesByPromotion,
};
