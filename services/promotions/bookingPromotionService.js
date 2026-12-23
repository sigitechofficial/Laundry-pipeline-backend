'use strict';

/**
 * Promotions at booking (docs/PROMOTIONS_CHECKOUT_PLAN.md, Phase 2).
 *
 * At booking we only know who, where, when and how they pay, so a booking checks
 * eligibility and holds (reserves) the promotions it may use. The money is decided
 * at invoice, on the real laundry items, like legacy coupons.
 *
 * Everything here is behind PROMOTIONS_CHECKOUT_ENABLED (checkoutFlag.js). A code
 * lives in one system only (Promotions or Coupons (Legacy)), so a code found in
 * coupon_codes goes to Promotions and anything else stays on the legacy path.
 */

const { Op } = require('sequelize');
const {
  couponCode: CouponCode,
  booking: Booking,
  promotionRedemption: Redemption,
  orderAdjustment: OrderAdjustment,
  promotionAuditLog: AuditLog,
  customerCreditEntry: CreditEntry,
  billingDetails: BillingDetails,
  cancelBooking: CancelBooking,
  customerSelectedService: CustomerSelectedService,
  customerSelectedServiceAddOn: CustomerSelectedServiceAddOn,
  service: Service,
  zone: Zone,
  categories: Categories,
} = require('../../models');
const { ValidationError, NotFoundError } = require('../../middlewares/universalErrorHandler');
const { CUSTOMER_RESERVE_MESSAGE, CASHBACK_RESERVE_MESSAGE } = require('../../utils/couponDiscount');
const { normalizePaymentType } = require('../../utils/invoicePaymentSummary');
const { customerPromotionName } = require('../../utils/promotionDisplayName');
const { isPromotionsCheckoutEnabled } = require('./checkoutFlag');
const { isCreditAtBookingEnabled, creditForPrepaidMinor } = require('./creditAtBooking');
const { buildPromotionContext } = require('./contextBuilder');
const { evaluateBookingEligibility, buildOfferLabel, evaluatePromotions, loadHeldPromotions, targetNamesByPromotion, REQUIRED_ITEM_RULES } = require('./promotionEngine');
const { effectiveValues, resolveDiscountMode, holdEstimateMinor } = require('./benefitHandlers');
const { toMinor, fromMinor, allocateMinor } = require('./moneyUtils');
const ledger = require('./redemptionService');
const credit = require('./customerCreditService');
const { COMPLETED, CANCELLED, REFUNDED } = require('../../constants/bookingStatusIds');
const { lineItemNames, displayLineName } = require('./promotionReportService');
const { bookingCurrency, bookingCurrencyCode, zoneCurrency } = require('../../utils/zoneCurrency');
const { categoryIdsToLookUp, missingService, missingServiceMessage } = require('./serviceFit');

const normalizeCode = (code) => String(code ?? '').trim().toUpperCase();

/** Does this code belong to Promotions? */
async function isPromotionCode(code) {
  const c = normalizeCode(code);
  if (!c) return false;
  return Boolean(await CouponCode.findOne({ where: { code: c, releasedAt: null }, attributes: ['id'] }));
}

/**
 * Where Promotions run, Coupons (Legacy) are switched off: a code that is not a Promotions
 * code is answered exactly like an unknown legacy code. (Bookings that already hold a
 * legacy coupon keep it on their invoice.)
 */
async function assertLegacyCodeAllowed(code, zoneId) {
  if (!normalizeCode(code) || !isPromotionsCheckoutEnabled(zoneId)) return;
  if (!(await isPromotionCode(code))) throw new NotFoundError('Coupon code is invalid or inactive');
}

/** Route a customer's code to Promotions only when the flag is on for the zone. */
async function usesPromotionCode(code, zoneId) {
  if (!normalizeCode(code) || !isPromotionsCheckoutEnabled(zoneId)) return false;
  return isPromotionCode(code);
}

function bookingContext({ zoneId, customerId, couponCode, paymentType, collectionDate, deliveryDate, excludeBookingId }) {
  return buildPromotionContext({
    zoneId,
    customerId,
    couponCodes: normalizeCode(couponCode) ? [couponCode] : [],
    paymentMethod: paymentType || null,
    collectionDate: collectionDate || null,
    deliveryDate: deliveryDate || null,
    customerAsOf: excludeBookingId ? { excludeBookingId } : {},
  });
}

const zoneOverrideOf = (promo, zoneId) =>
  (promo.zoneOverrides || []).find((zo) => Number(zo.zoneId) === Number(zoneId) && zo.isActive !== false) || null;

function zoneIdsOf(promo) {
  const raw = promo.zoneIds;
  const list = Array.isArray(raw) ? raw : (() => { try { return JSON.parse(raw || '[]'); } catch { return []; } })();
  return (list || []).map(Number).filter(Boolean);
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const listOf = (items) => {
  const xs = items.filter(Boolean);
  return xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} or ${xs[xs.length - 1]}`;
};

/**
 * Why a code cannot be used, in words a customer understands. Built-in rules (limits,
 * budget, first order, schedule) already carry a customer message; condition rules only
 * carry a technical one, so they are rewritten from the promotion's own condition.
 */
function customerReason(reason, promo) {
  if (!reason) return null;
  if (reason.code) return reason.reason;
  const cond = (promo?.conditions || []).find((c) => c.conditionType === reason.type);
  const values = Array.isArray(cond?.value) ? cond.value : [];
  switch (reason.type) {
    case 'PAYMENT_METHOD':
      return `This offer is only for ${listOf(values)} payments.`;
    case 'COLLECTION_DAY':
      return `This offer is only for collections on ${listOf(values.map((d) => DAY_NAMES[Number(d)]))}.`;
    case 'DELIVERY_DAY':
      return `This offer is only for deliveries on ${listOf(values.map((d) => DAY_NAMES[Number(d)]))}.`;
    case 'FIRST_ORDER':
      return 'This offer is only for your first order.';
    case 'ZONE':
      return 'This offer is not valid in your area.';
    case 'SCHEDULE':
    case 'BOOKING_TIME':
      return 'This offer is not available at this time.';
    case 'COUPON':
      return 'This code cannot be used with this offer.';
    default:
      return 'This offer is not available for your account.';
  }
}

/**
 * A code for some services only (e.g. Dry Clean) on an order without them would give
 * £0 at invoice, so it is turned away now. Only when we know the order's services.
 */
async function assertOrderHasOfferService(promo, serviceIds) {
  const chosen = (Array.isArray(serviceIds) ? serviceIds : []).map(Number).filter((n) => n > 0);
  if (!chosen.length) return;
  const categoryIds = categoryIdsToLookUp(promo);
  const categoryServiceIds = new Map();
  if (categoryIds.length) {
    const rows = await Categories.findAll({ where: { id: categoryIds }, attributes: ['id', 'serviceId'] });
    for (const r of rows) categoryServiceIds.set(Number(r.id), Number(r.serviceId));
  }
  const missing = missingService(promo, chosen, categoryServiceIds);
  if (!missing) return;
  const rows = await Service.findAll({ where: { id: missing.serviceIds }, attributes: ['id', 'name'] });
  const names = new Map(rows.map((r) => [Number(r.id), r.name]));
  throw new ValidationError(missingServiceMessage(missing, (id) => names.get(id)));
}

/**
 * Checkout code check for a Promotions code. Returns the same shape as the legacy
 * couponService.validateCoupon, so POST /customer/applyCoupon and installed apps keep
 * working. Throws ValidationError with a customer-facing message, like legacy.
 */
async function validateCodeForCheckout({ code, customerId, zoneId, laundryCartAmount = 0, paymentType, collectionDate, deliveryDate, serviceIds }) {
  if (zoneId == null || zoneId === '') {
    throw new ValidationError('Choose a collection address in a valid zone to use this code.');
  }
  const context = await bookingContext({ zoneId, customerId, couponCode: code, paymentType, collectionDate, deliveryDate });
  const { eligible, rejected, couponErrors } = await evaluateBookingEligibility(context);
  if (couponErrors.length) throw new ValidationError(couponErrors[0].message);

  const normalized = normalizeCode(code);
  const hit = eligible.find((e) => e.coupon && normalizeCode(e.coupon.code) === normalized);
  if (!hit) {
    const why = rejected.find((r) => r.coupon && normalizeCode(r.coupon.code) === normalized);
    throw new ValidationError(customerReason(why?.reasons?.[0], why?.promotion) || 'This offer is not available right now.');
  }

  const promo = hit.promotion;
  await assertOrderHasOfferService(promo, serviceIds);
  return codeOfferResponse(promo, { zoneId, laundryCartAmount, code: hit.coupon.code });
}

/** What the checkout shows for a code that is accepted (legacy applyCoupon shape). */
async function codeOfferResponse(promo, { zoneId, laundryCartAmount = 0, code, referral = false }) {
  const zoneOverride = zoneOverrideOf(promo, zoneId);
  const values = effectiveValues(promo, zoneOverride);
  const ids = zoneIdsOf(promo);
  const names = await targetNamesByPromotion([promo]);
  const label = buildOfferLabel(promo, zoneOverride, names.get(Number(promo.id)));
  const laundry = Number(laundryCartAmount) || 0;
  return {
    couponId: promo.id,
    promotionId: promo.id,
    discountAmt: 0,
    finalAmount: laundry,
    laundryCartAmount: laundry,
    minOrderAmount: values.minSubtotal != null && values.minSubtotal > 0 ? values.minSubtotal : null,
    minOrderDeferred: true,
    appliesAt: 'invoice',
    appliesTo: 'laundry',
    prepaidUnchanged: true,
    zoneScope: promo.zoneScopeMode === 'all' || !ids.length ? 'all' : 'specific',
    zoneIds: ids,
    offerLabel: label,
    benefitType: promo.benefitType,
    customerMessage: `${label}. ${promo.benefitType === 'cashback' ? CASHBACK_RESERVE_MESSAGE : CUSTOMER_RESERVE_MESSAGE}`,
    couponData: {
      code,
      discountType: resolveDiscountMode(promo) === 'percent' ? 'percentage' : 'flat',
      discountValue: values.discountValue,
    },
    ...(referral ? { referral: true } : {}),
  };
}

/**
 * A friend's referral code typed in the checkout code box (services/referrals/referralService.js).
 * Not a referral code → null, and the normal code checks run. Otherwise the customer is linked
 * to the inviter (if not yet) and gets the referral offer's answer, or a ValidationError
 * saying why it cannot be used. The offer itself is automatic: the order needs no code.
 */
async function referralCheckoutOffer({ code, customerId, zoneId, laundryCartAmount = 0, paymentType, collectionDate, deliveryDate, serviceIds }) {
  const referrals = require('../referrals/referralService');
  const hit = await referrals.checkoutCode({ customerId, code });
  if (!hit) return null;
  if (zoneId == null || zoneId === '') {
    throw new ValidationError('Choose a collection address in a valid zone to use this code.');
  }
  if (!isPromotionsCheckoutEnabled(zoneId)) throw new ValidationError('Referral offers are not available in your area yet.');
  const context = await bookingContext({ zoneId, customerId, couponCode: null, paymentType, collectionDate, deliveryDate });
  const { eligible, rejected } = await evaluateBookingEligibility(context);
  const own = eligible.find((e) => Number(e.promotion.id) === Number(hit.promotionId));
  if (!own) {
    const why = rejected.find((r) => Number(r.promotion?.id ?? r.promotionId) === Number(hit.promotionId));
    throw new ValidationError(customerReason(why?.reasons?.[0], why?.promotion) || 'Your referral offer is not available right now.');
  }
  await assertOrderHasOfferService(own.promotion, serviceIds);
  return codeOfferResponse(own.promotion, { zoneId, laundryCartAmount, code: hit.code, referral: true });
}

/**
 * After the booking row exists: hold every promotion it may use (the entered code's
 * promotion plus automatic ones). One promotion failing to reserve (limit just reached)
 * never blocks the booking; it is logged and skipped.
 */
async function attachAtBooking({ bookingId, customerId, zoneId, couponCode, paymentType, collectionDate, deliveryDate }) {
  if (!bookingId || !isPromotionsCheckoutEnabled(zoneId)) return { reserved: [], skipped: [] };
  const code = (await usesPromotionCode(couponCode, zoneId)) ? couponCode : null;
  const context = await bookingContext({ zoneId, customerId, couponCode: code, paymentType, collectionDate, deliveryDate, excludeBookingId: bookingId });
  const { eligible } = await evaluateBookingEligibility(context);

  const reserved = [];
  const skipped = [];
  for (const { promotion, coupon } of eligible) {
    try {
      const row = await ledger.reserveRedemption({
        promotionId: promotion.id,
        customerId,
        couponCode: coupon?.code || null,
        zoneId,
        bookingId,
        estimatedAmount: fromMinor(holdEstimateMinor(promotion, zoneOverrideOf(promotion, zoneId), context.zone?.minOrderMinor)),
        idempotencyKey: ledger.bookingReservationKey(bookingId, promotion.id),
      });
      reserved.push(row.id);
    } catch (err) {
      skipped.push({ promotionId: promotion.id, reason: err.code || err.message });
    }
  }
  if (skipped.length) console.warn(`[promotions] booking ${bookingId}: promotions not held`, skipped);
  return { reserved, skipped };
}

/**
 * The customer's credit pays its part of a card order's booking payment (minimum + service fee
 * + tip) before the card does (docs/CREDIT_AT_BOOKING.md). Call it before the card is held or
 * charged; calling it again with a new amount moves only the difference. Cash orders pay
 * nothing at booking, so their credit comes off the invoice as before.
 *
 * Never throws: when credit cannot be read or held, the card pays what the credit does not.
 * @param {{ bookingId: number, customerId: number, zoneId: number, paymentType?: string, prepaidTotal: number }} p
 * @returns {{ creditUsed: number, cardAmount: number }} what each pays of `prepaidTotal`
 */
async function applyCreditAtBooking({ bookingId, customerId, zoneId, paymentType, prepaidTotal }) {
  const total = Math.max(0, roundMoney(prepaidTotal));
  if (!bookingId || normalizePaymentType(paymentType) === 'cash') return { creditUsed: 0, cardAmount: total };
  let creditUsed = 0;
  try {
    creditUsed = isCreditAtBookingEnabled(zoneId)
      ? await credit.holdPrepaidForBooking({
        customerId, bookingId, amount: total, currency: (await bookingCurrencyCode(bookingId)),
      })
      : (await credit.prepaidOnBooking(bookingId)).amount;
  } catch (err) {
    console.error(`[credit] booking ${bookingId}: credit at booking failed`, err.message);
    // The hold rolled back: what the booking already held before this call still counts.
    creditUsed = await credit.prepaidOnBooking(bookingId).then((s) => s.amount).catch(() => 0);
  }
  creditUsed = Math.min(total, roundMoney(creditUsed));
  await BillingDetails.update({ creditAtBooking: creditUsed }, { where: { bookingId } });
  return { creditUsed, cardAmount: roundMoney(total - creditUsed) };
}

/**
 * What applyCreditAtBooking would do for a card order in this zone right now (nothing is held).
 * The checkout shows it; the booking works it out again, so a stale quote never charges wrong.
 */
async function quoteCreditAtBooking({ customerId, zoneId, tipAmount = 0 }) {
  const z = await Zone.findByPk(zoneId, { attributes: ['id', 'zoneMinimumAmount', 'serviceCharge'] });
  if (!z) throw new NotFoundError('Zone not found');
  const { currencyCode, currencySymbol } = await zoneCurrency(zoneId);
  const minimumOrder = roundMoney(z.zoneMinimumAmount);
  const serviceFee = roundMoney(z.serviceCharge);
  const tip = roundMoney(tipAmount);
  const total = roundMoney(minimumOrder + serviceFee + tip);
  const enabled = isCreditAtBookingEnabled(zoneId);
  const balance = await credit.availableIn(customerId, currencyCode);
  const creditUsed = enabled ? fromMinor(creditForPrepaidMinor(toMinor(total), toMinor(balance), currencyCode)) : 0;
  const onCard = roundMoney(total - creditUsed);
  const m = (n) => `${currencySymbol}${roundMoney(n).toFixed(2)}`;
  const left = roundMoney(balance - creditUsed);
  let message = null;
  if (creditUsed > 0) {
    message = onCard > 0
      ? `${m(creditUsed)} of your credit is used now, so your card pays ${m(onCard)}.`
      : `Your credit covers this payment, so nothing is held on your card now.`;
    if (left > 0) message += ` ${m(left)} credit is left for the rest of your bill or your next order.`;
  } else if (balance > 0) {
    message = `You have ${m(balance)} credit. It is used automatically on your final bill.`;
  }
  return {
    enabled, currency: currencyCode, currencySymbol, minimumOrder, serviceFee, tip,
    total, creditBalance: balance, creditUsed, onCard, creditLeft: left, message,
  };
}

/** Booking did not go ahead (card hold failed, cancelled before payment): give the holds back. */
async function releaseForBooking(bookingId, reason) {
  if (!bookingId) return 0;
  await credit.releaseForBooking(bookingId, reason).catch((err) => {
    console.error(`[credit] booking ${bookingId}: release failed`, err.message);
  });
  try {
    return await ledger.releaseBookingRedemptions(bookingId, reason);
  } catch (err) {
    console.error(`[promotions] booking ${bookingId}: release failed`, err.message);
    return 0;
  }
}

// ─── Invoice (Phase 3) ──────────────────────────────────────────────────────

const PROMOTION_ADJUSTMENT_CLASSES = ['ITEM_PROMOTION', 'BASKET_PROMOTION', 'DELIVERY_PROMOTION'];
const NOT_APPLIED_PAID_AT_BOOKING = 'Already covered by the amount paid at booking. That part is given back when the order is completed: to your card, or to your credit if credit paid for it.';
const NOT_APPLIED_DEFAULT = 'This offer does not apply to the items on this order.';
const roundMoney = (n) => fromMinor(toMinor(n));

/** Promotion discount already written on the booking (positive £). */
async function storedPromotionDiscount(bookingId) {
  const rows = await OrderAdjustment.findAll({
    where: { bookingId, appliedBy: 'system', adjustmentClass: PROMOTION_ADJUSTMENT_CLASSES, reversedAt: null },
    attributes: ['amount'],
  });
  return roundMoney(rows.reduce((s, r) => s + Math.abs(Number(r.amount) || 0), 0));
}

/** The invoice's active laundry lines in engine form (same rows/prices as sumActiveBookingServicesSubtotal). */
async function invoiceLineItems(bookingId) {
  const rows = await CustomerSelectedService.findAll({
    where: { bookingId, status: true },
    attributes: ['id', 'serviceId', 'categoryId', 'subCategoryId', 'categoryPrice', 'items'],
    include: [{ model: CustomerSelectedServiceAddOn, as: 'addOns', attributes: ['addOnServiceId', 'price', 'items'] }],
  });
  const qtyOf = (items) => {
    const n = parseInt(items, 10);
    return Number.isFinite(n) && n > 0 ? n : 1;
  };
  const priceOf = (v) => {
    const n = parseFloat(v);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  };
  const lines = [];
  for (const row of rows) {
    const ids = {
      serviceId: row.serviceId != null ? Number(row.serviceId) : null,
      categoryId: row.categoryId != null ? Number(row.categoryId) : null,
    };
    lines.push({ ...ids, subCategoryId: row.subCategoryId != null ? Number(row.subCategoryId) : null, addonId: null, price: priceOf(row.categoryPrice), qty: qtyOf(row.items) });
    for (const addOn of row.addOns || []) {
      lines.push({
        ...ids,
        subCategoryId: null,
        addonId: Number(addOn.addOnServiceId) || null,
        // The garment this add-on is on, for offers that include add-ons.
        parentSubCategoryId: row.subCategoryId != null ? Number(row.subCategoryId) : null,
        price: priceOf(addOn.price),
        qty: qtyOf(addOn.items),
      });
    }
  }
  return lines;
}

/**
 * Decision: the discount never exceeds what is still payable after the prepaid amount
 * (no refunds). When it would, the allowance is shared across the applied promotions in
 * proportion to their savings, and within each promotion across its lines.
 */
function capApplied(applied, allowanceMinor) {
  const totalMinor = applied.reduce((s, a) => s + (a.totalSavingMinor || 0), 0);
  if (totalMinor <= allowanceMinor) return { applied, totalMinor, capped: false };
  const shares = allocateMinor(allowanceMinor, applied.map((a) => a.totalSavingMinor || 0));
  const out = applied.map((a, i) => {
    const lineShares = allocateMinor(shares[i], a.adjustments.map((adj) => Math.abs(adj.amountMinor || 0)));
    return {
      ...a,
      totalSavingMinor: shares[i],
      totalSaving: fromMinor(shares[i]),
      adjustments: a.adjustments.map((adj, j) => ({ ...adj, amountMinor: -lineShares[j], amount: -fromMinor(lineShares[j]) })),
    };
  });
  return { applied: out, totalMinor: shares.reduce((s, v) => s + v, 0), capped: true };
}

/**
 * The engine context an invoice is priced with: the booking's lines, judged as of the
 * booking (its time, its customer history; later orders do not count).
 * @param {{ id, customerId, zoneId, paymentType, createdAt, collectionDate, deliveryDate }} b
 * @param {Array} lineItems invoice lines in engine form (invoiceLineItems)
 */
function invoicePricingContext(b, lineItems) {
  return buildPromotionContext({
    zoneId: b.zoneId,
    customerId: b.customerId,
    allowRawBasket: true,
    basket: { lineItems, deliveryFee: 0 },
    paymentMethod: normalizePaymentType(b.paymentType),
    collectionDate: b.collectionDate,
    deliveryDate: b.deliveryDate,
    allowClockOverride: true,
    currentTime: b.createdAt,
    customerAsOf: { excludeBookingId: b.id, before: b.createdAt },
  });
}

/**
 * Price the booking's held promotions on the real invoice lines.
 *
 * @param {{ bookingId: number, allowance: number, currency?: string }} params allowance = most
 *   the promotions may take off (payable balance before discount, minus any legacy coupon
 *   discount); currency = the booking zone's currency code when the caller resolved it
 * @returns {{ amount: number, applied: Array, frozen: boolean, capped: boolean }}
 *   frozen — paid already: the stored discount is returned unchanged.
 */
async function priceAtInvoice({ bookingId, allowance, currency, shrinkPaid = false }) {
  const ledgerOptions = currency ? { currency } : undefined;
  const none = { amount: 0, applied: [], frozen: false, capped: false };
  const b = await Booking.findByPk(bookingId, {
    attributes: ['id', 'customerId', 'zoneId', 'paymentType', 'createdAt', 'collectionDate', 'deliveryDate'],
  });
  if (!b) return none;

  // Once paid, the discount is locked: later invoice edits never raise it. When items come
  // off a paid bill (shrinkPaid), it may only go down to what the offer gives on what is left.
  if (await Redemption.count({ where: { bookingId, status: 'COMMITTED' } })) {
    const stored = await storedPromotionDiscount(bookingId);
    if (shrinkPaid && stored > 0) {
      try {
        return await shrinkPaidPromotions({ b, allowance, stored, ledgerOptions });
      } catch (err) {
        // Never lose the booking's discount on a pricing error: keep what was paid with.
        console.error(`[promotions] booking ${bookingId}: paid offer not re-priced, kept ${stored}`, err.message);
      }
    }
    return { ...none, amount: stored, frozen: true };
  }

  const holds = isPromotionsCheckoutEnabled(b.zoneId)
    ? await Redemption.findAll({ where: { bookingId, status: 'RESERVED' } })
    : [];
  if (!holds.length) {
    // Flag off (kill switch) or nothing held: no promotion lines on an unpaid invoice.
    if (await storedPromotionDiscount(bookingId)) await ledger.writeOrderAdjustments(bookingId, [], ledgerOptions);
    return none;
  }

  const promotions = await loadHeldPromotions([...new Set(holds.map((h) => h.promotionId))], b.zoneId);
  await targetNamesByPromotion(promotions); // fills requiredItemNames for "Not applied: no … in this order"
  const promoById = new Map(promotions.map((p) => [Number(p.id), p]));
  const coupons = new Map(holds.filter((h) => h.couponCodeId).map((h) => [h.promotionId, { id: h.couponCodeId, code: h.couponCode }]));
  const context = await invoicePricingContext(b, await invoiceLineItems(bookingId));
  const result = await evaluatePromotions(context, { promotions, coupons });
  const { applied, totalMinor, capped } = capApplied(result.applied, Math.max(0, toMinor(allowance)));

  await ledger.writeOrderAdjustments(bookingId, applied, ledgerOptions);
  const byPromotion = new Map(applied.map((a) => [a.promotionId, a]));
  const fullByPromotion = new Map(result.applied.map((a) => [a.promotionId, a.totalSavingMinor || 0]));
  const rejectedReason = new Map((result.rejected || []).map((r) => {
    const first = r.reasons?.find((x) => x?.reason) || null;
    const needs = promoById.get(Number(r.promotionId))?.requiredItemNames;
    // An "only if the order includes…" offer whose item isn't there: say which item.
    if (first && REQUIRED_ITEM_RULES.includes(first.type) && needs?.length) {
      return [r.promotionId, `Not applied: no ${listOf(needs)} in this order.`];
    }
    return [r.promotionId, first?.reason || null];
  }));
  for (const h of holds) {
    const a = byPromotion.get(h.promotionId);
    const amount = fromMinor(a?.totalSavingMinor || 0);
    const full = fromMinor(fullByPromotion.get(h.promotionId) || 0);
    const cashback = fromMinor(a?.cashbackMinor || 0);
    // Why a held offer gives nothing on this invoice (shown to the customer and the shop).
    const reason = amount > 0 || cashback > 0 ? null
      : rejectedReason.get(h.promotionId)
        || (full > 0 ? NOT_APPLIED_PAID_AT_BOOKING : NOT_APPLIED_DEFAULT);
    // discountAmount is always written once priced, so "priced at £0" differs from "not priced yet".
    if (h.discountAmount == null || Number(h.discountAmount) !== amount || Number(h.fullDiscountAmount) !== full
      || Number(h.cashbackAmount || 0) !== cashback || (h.reason || null) !== reason) {
      await h.update({ discountAmount: amount, fullDiscountAmount: full, cashbackAmount: cashback || null, reason });
    }
  }

  return {
    amount: fromMinor(totalMinor),
    capped,
    frozen: false,
    applied: applied.map((a) => ({
      promotionId: a.promotionId,
      name: a.promotionName,
      couponCode: a.couponCode,
      amount: fromMinor(a.totalSavingMinor),
      cashback: fromMinor(a.cashbackMinor || 0),
    })),
  };
}

/**
 * Items came off a paid bill: price its offers again on the lines that are left, as if the
 * removed items had never been on it. Each offer only goes down (never above what it gave
 * when paid), and all together never above what is still payable (`allowance`).
 * Offers that are no longer on file keep the paid discount (nothing to price them with).
 * @returns {{ amount: number, applied: Array, frozen: true, capped: boolean, shrunk: number }}
 */
async function shrinkPaidPromotions({ b, allowance, stored, ledgerOptions }) {
  const bookingId = b.id;
  const keep = { amount: stored, applied: [], frozen: true, capped: false, shrunk: 0 };
  const rows = await Redemption.findAll({ where: { bookingId, status: 'COMMITTED' } });
  if (!rows.length) return keep;
  const ids = [...new Set(rows.map((r) => Number(r.promotionId)))];
  const promotions = await loadHeldPromotions(ids, b.zoneId);
  if (promotions.length !== ids.length) return keep;

  const coupons = new Map(rows.filter((r) => r.couponCodeId).map((r) => [r.promotionId, { id: r.couponCodeId, code: r.couponCode }]));
  const context = await buildPromotionContext({
    zoneId: b.zoneId,
    customerId: b.customerId,
    allowRawBasket: true,
    basket: { lineItems: await invoiceLineItems(bookingId), deliveryFee: 0 },
    paymentMethod: normalizePaymentType(b.paymentType),
    collectionDate: b.collectionDate,
    deliveryDate: b.deliveryDate,
    allowClockOverride: true,
    currentTime: b.createdAt,
    customerAsOf: { excludeBookingId: b.id, before: b.createdAt },
  });
  const result = await evaluatePromotions(context, { promotions, coupons });

  // Never more per offer than it gave when the bill was paid.
  const paidBy = new Map();
  for (const r of rows) paidBy.set(Number(r.promotionId), (paidBy.get(Number(r.promotionId)) || 0) + toMinor(r.discountAmount || 0));
  const limited = result.applied.map((a) => {
    const cap = paidBy.get(Number(a.promotionId)) || 0;
    if ((a.totalSavingMinor || 0) <= cap) return a;
    return capApplied([a], cap).applied[0];
  });
  const { applied, totalMinor, capped } = capApplied(limited, Math.max(0, Math.min(toMinor(allowance), toMinor(stored))));
  if (totalMinor >= toMinor(stored)) return keep;

  await ledger.writeOrderAdjustments(bookingId, applied, ledgerOptions);
  const byPromotion = new Map(applied.map((a) => [Number(a.promotionId), a]));
  const fullByPromotion = new Map(result.applied.map((a) => [Number(a.promotionId), a.totalSavingMinor || 0]));
  for (const r of rows) {
    const a = byPromotion.get(Number(r.promotionId));
    const amountMinor = Math.min(toMinor(r.discountAmount || 0), a?.totalSavingMinor || 0);
    const fullMinor = Math.min(
      r.fullDiscountAmount == null ? Infinity : toMinor(r.fullDiscountAmount),
      fullByPromotion.get(Number(r.promotionId)) || 0
    );
    const cashbackMinor = Math.min(toMinor(r.cashbackAmount || 0), a?.cashbackMinor || 0);
    await r.update({
      discountAmount: fromMinor(amountMinor),
      fullDiscountAmount: fromMinor(fullMinor),
      cashbackAmount: cashbackMinor ? fromMinor(cashbackMinor) : null,
    });
  }
  return {
    amount: fromMinor(totalMinor),
    capped,
    frozen: true,
    shrunk: fromMinor(toMinor(stored) - totalMinor),
    applied: applied.map((a) => ({
      promotionId: a.promotionId,
      name: a.promotionName,
      couponCode: a.couponCode,
      amount: fromMinor(a.totalSavingMinor),
      cashback: fromMinor(a.cashbackMinor || 0),
    })),
  };
}

/**
 * Customer credit on the invoice (docs/CASHBACK_CREDIT_PLAN.md): after promotions, the
 * customer's credit pays as much of what is still payable as it can. Paid invoices keep
 * their credit; with the flag off (kill switch) an unpaid invoice uses none.
 *
 * @param {{ bookingId: number, allowance: number, currency?: string }} params allowance = payable
 *   after discounts; currency = the booking zone's currency code when the caller resolved it
 * @returns {{ amount: number, previous: number }} previous = credit the stored discount included
 */
async function priceCreditAtInvoice({ bookingId, allowance, currency, shrinkPaid = false }) {
  const before = await credit.spentOnBooking(bookingId);
  if (before.committed) {
    // Items came off a paid bill: credit it no longer needs goes back to the customer's
    // credit (never to the card). It only goes down: card money pays any later rise.
    if (shrinkPaid && before.amount > Math.max(0, Number(allowance) || 0) + 0.004) {
      try {
        const { kept, returned } = await credit.returnUnusedInvoiceCredit({
          bookingId,
          keepAmount: Math.max(0, Number(allowance) || 0),
          reason: 'Items removed from a paid order',
        });
        if (returned > 0) notifyCreditReturned(bookingId, returned);
        return { amount: kept, previous: before.amount, returned };
      } catch (err) {
        console.error(`[credit] booking ${bookingId}: unused credit not returned, kept ${before.amount}`, err.message);
      }
    }
    return { amount: before.amount, previous: before.amount };
  }
  const b = await Booking.findByPk(bookingId, {
    attributes: ['id', 'customerId', 'zoneId', 'bookingStatusId'],
    include: [{ association: 'billingDetail', attributes: ['paymentStatus'], required: false }],
  });
  if (!b) return { amount: 0, previous: before.amount };
  // A paid invoice is never re-priced: keep what it was paid with (commit a missed hold).
  if (b.billingDetail?.paymentStatus === 'Paid') {
    if (before.amount) await credit.commitForBooking(bookingId);
    return { amount: before.amount, previous: before.amount };
  }
  // Cancelled: by status, or by a cancel record (the agent cancel path sets status 13).
  if ([CANCELLED, REFUNDED].includes(Number(b.bookingStatusId)) || (await CancelBooking.count({ where: { bookingId } }))) {
    if (before.amount) await credit.releaseForBooking(bookingId, 'Booking closed');
    return { amount: 0, previous: before.amount };
  }
  try {
    const amount = isPromotionsCheckoutEnabled(b.zoneId)
      ? await credit.holdForBooking({
        customerId: b.customerId,
        bookingId,
        amount: Math.max(0, allowance),
        currency: currency || await bookingCurrencyCode(bookingId),
      })
      // Only the credit on the invoice; what already paid at booking stays paid.
      : (before.amount
        ? await credit.holdForBooking({ customerId: b.customerId, bookingId, amount: 0, currency: currency || await bookingCurrencyCode(bookingId) })
        : 0);
    return { amount, previous: before.amount };
  } catch (err) {
    // Lock conflict or similar: keep the previous hold (the transaction rolled back).
    console.error(`[credit] booking ${bookingId}: pricing failed, keeping the held ${before.amount}`, err.message);
    return { amount: before.amount, previous: before.amount };
  }
}

// ─── Payment and lifecycle (Phase 4) ────────────────────────────────────────

/**
 * The booking is paid: commit the holds that applied, with the amounts last priced on
 * the invoice (the same pricing the charge was computed from), and release the ones that
 * did not apply. Idempotent, and never throws into the payment flow.
 */
async function settleForBooking(bookingId) {
  const out = { committed: 0, released: 0 };
  if (!bookingId) return out;
  try {
    const holds = await Redemption.findAll({ where: { bookingId, status: 'RESERVED' }, order: [['id', 'ASC']] });
    for (const h of holds) {
      const amount = Number(h.discountAmount) || 0;
      // The offer still counts when the invoice could not take it (already paid at booking):
      // its unused part becomes credit at completion (issueDiscountCreditForBooking).
      const unusedMinor = toMinor(h.fullDiscountAmount) - toMinor(amount);
      if (amount > 0 || Number(h.cashbackAmount) > 0 || (h.fullDiscountAmount != null && unusedMinor > 0)) {
        await ledger.commitRedemption(h.id, bookingId, amount);
        out.committed++;
      } else {
        await ledger.releaseRedemption(h.id, 'Did not apply on the paid invoice');
        out.released++;
      }
    }
    out.creditCommitted = await credit.commitForBooking(bookingId);
    // Cash collected at the door can be recorded after the booking is completed.
    out.cashbackIssued = await issueCashbackForBooking(bookingId);
    out.discountCreditIssued = await issueDiscountCreditForBooking(bookingId);
  } catch (err) {
    console.error(`[promotions] booking ${bookingId}: settle failed`, err.message);
    out.error = err.message;
  }
  return out;
}

/** Full refund: reverse the committed promotions (usage and campaign budget come back). */
async function reverseForBooking(bookingId, reason) {
  if (!bookingId) return 0;
  const why = reason || 'Booking refunded';
  try {
    await credit.reverseCashbackForBooking(bookingId, why);
    await credit.restoreSpendForBooking(bookingId, why);
    // Credit still held (refunded before the order was finished) goes straight back.
    await credit.releaseForBooking(bookingId, why);
  } catch (err) {
    console.error(`[credit] booking ${bookingId}: refund handling failed`, err.message);
  }
  try {
    return await ledger.reverseBookingRedemptions(bookingId, why);
  } catch (err) {
    console.error(`[promotions] booking ${bookingId}: reverse failed`, err.message);
    return 0;
  }
}

/** Push to the customer that cashback reached their credit (fire-and-forget). */
function notifyCashback(customerId, bookingId, amount) {
  try {
    const { sendNotification } = require('../../utils/notification');
    // In the booking's currency (its zone's).
    bookingCurrency(bookingId).then(({ currencySymbol }) => sendNotification(
      customerId,
      'Cashback added',
      `${currencySymbol}${amount.toFixed(2)} cashback from your order is now in your credit. It is used automatically on your next order.`,
      { bookingId: String(bookingId), type: 'cashback_credited' }
    )).catch((err) => console.warn(`[credit] cashback notification failed for booking ${bookingId}:`, err?.message || err));
  } catch (err) {
    console.warn('[credit] cashback notification failed:', err?.message || err);
  }
}

/**
 * Cashback is credited after delivery: the booking is Completed and its invoice is paid
 * (the cashback promotions are committed). Idempotent; never throws into the caller.
 * @returns {number} cashback lots created now
 */
async function issueCashbackForBooking(bookingId) {
  if (!bookingId) return 0;
  try {
    const b = await Booking.findByPk(bookingId, { attributes: ['id', 'customerId', 'bookingStatusId'] });
    if (!b || Number(b.bookingStatusId) !== COMPLETED) return 0;
    const rows = await Redemption.findAll({
      where: { bookingId, status: 'COMMITTED', cashbackAmount: { [Op.gt]: 0 } },
      include: [{ association: 'promotion', attributes: ['id', 'name'] }],
    });
    let issued = 0;
    for (const r of rows) {
      const { created } = await credit.earnCashback({
        customerId: r.customerId,
        bookingId,
        promotionId: r.promotionId,
        redemptionId: r.id,
        amount: Number(r.cashbackAmount),
        currency: r.currency, // the order's (its zone's), stored on the redemption
        description: `Cashback from order #${bookingId}${r.promotion?.name ? ` (${r.promotion.name})` : ''}`,
      });
      if (created) {
        issued++;
        notifyCashback(r.customerId, bookingId, Number(r.cashbackAmount));
      }
    }
    return issued;
  } catch (err) {
    console.error(`[credit] booking ${bookingId}: cashback failed`, err.message);
    return 0;
  }
}

/** Push to the customer that part of what they paid came back as credit (fire-and-forget). */
function notifyDiscountCredit(customerId, bookingId, amount) {
  try {
    const { sendNotification } = require('../../utils/notification');
    // In the booking's currency (its zone's).
    bookingCurrency(bookingId).then(({ currencySymbol }) => sendNotification(
      customerId,
      'Credit returned',
      `${currencySymbol}${amount.toFixed(2)} of the credit you used on order #${bookingId} is back in your credit, because your offer covered it. It is used automatically on your next order.`,
      { bookingId: String(bookingId), type: 'discount_credited' }
    )).catch((err) => console.warn(`[credit] discount credit notification failed for booking ${bookingId}:`, err?.message || err));
  } catch (err) {
    console.warn('[credit] discount credit notification failed:', err?.message || err);
  }
}

/** Items came off a paid order: tell the customer the credit it no longer needs is back. */
function notifyCreditReturned(bookingId, amount) {
  try {
    const { sendNotification } = require('../../utils/notification');
    Promise.all([
      Booking.findByPk(bookingId, { attributes: ['id', 'customerId', 'orderTrackId'] }),
      bookingCurrency(bookingId),
    ]).then(([b, { currencySymbol }]) => b?.customerId && sendNotification(
      b.customerId,
      'Credit returned',
      `${currencySymbol}${Number(amount).toFixed(2)} of the credit used on order #${b.orderTrackId || bookingId} is back in your credit, because items were taken off the order. It is used automatically on your next order.`,
      { bookingId: String(bookingId), type: 'credit_returned' }
    )).catch((err) => console.warn(`[credit] credit returned notification failed for booking ${bookingId}:`, err?.message || err));
  } catch (err) {
    console.warn('[credit] credit returned notification failed:', err?.message || err);
  }
}

/**
 * How the part of an offer the invoice could not take (it was already paid at booking) goes
 * back: the card is refunded first, then the credit used at booking returns to credit. Pure.
 * required = what the order costs after the whole offer (tips paid on their own left out).
 * @returns {{ required:number, creditBack:number }}
 */
function leftoverCreditBack({ summary, leftover, separateTips = 0 }) {
  const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const total = r2(summary?.orderSummary?.totalOrderAmount);
  const discount = r2(summary?.orderSummary?.discount);
  const creditAtBooking = Math.max(0, r2(summary?.paidAtBooking?.creditUsed));
  const required = Math.max(0, r2(total - discount - r2(leftover) - r2(separateTips)));
  // Credit pays first, so it is kept first: only credit above what the order needs comes back.
  const creditBack = r2(Math.min(creditAtBooking, Math.max(0, creditAtBooking - required)));
  return { required, creditBack };
}

/**
 * The part of a discount the paid invoice could not take (already paid at booking, e.g. a card
 * order at the minimum) goes back once the order is Completed — the same moment cashback is
 * credited: card money is refunded to the card, credit used at booking returns to credit.
 * An offer bigger than the order is never paid out: only money actually paid comes back.
 * Cash orders pay nothing before the invoice, so they never have a leftover.
 * Idempotent (the refund is worked out from what the card still holds); never throws.
 * @returns {number} credit lots created + card refunds made now
 */
async function issueDiscountCreditForBooking(bookingId) {
  if (!bookingId) return 0;
  try {
    const b = await Booking.findByPk(bookingId, { attributes: ['id', 'customerId', 'bookingStatusId', 'paymentType'] });
    if (!b || Number(b.bookingStatusId) !== COMPLETED) return 0;
    if (normalizePaymentType(b.paymentType) === 'cash') return 0;
    const rows = await Redemption.findAll({
      where: { bookingId, status: 'COMMITTED' },
      include: [{ association: 'promotion', attributes: ['id', 'name', 'benefitType', 'systemKey'] }],
      order: [['id', 'ASC']],
    });
    const owed = rows.filter((r) => r.promotion?.benefitType !== 'cashback'
      && r.fullDiscountAmount != null && toMinor(r.fullDiscountAmount) > toMinor(r.discountAmount));
    if (!owed.length) return 0;
    const leftover = fromMinor(owed.reduce((s, r) => s + toMinor(r.fullDiscountAmount) - toMinor(r.discountAmount), 0));
    const names = [...new Set(owed.map((r) => customerPromotionName(r.promotion)).filter(Boolean))].join(', ');

    const invoice = require('../Agent/invoiceManagementService');
    const refunds = require('../Agent/onHoldRemovalRefundService');
    const summary = await invoice.getPaymentSummaryForBooking(bookingId);
    const position = await refunds.cardPosition(bookingId);
    if (!position.verified) {
      // Stripe could not be read: try again on the next job run rather than guess.
      console.warn(`[credit] booking ${bookingId}: offer leftover waits, card payments could not be read`);
      return 0;
    }
    const { creditBack } = leftoverCreditBack({ summary, leftover, separateTips: position.separateTips });
    // Credit this order already got for its leftover (earlier code credited all of it): that
    // much is not refunded to the card as well.
    const earlier = await CreditEntry.findAll({
      where: { bookingId, type: 'ADJUST', idempotencyKey: { [Op.like]: `discount-credit-booking-${bookingId}-promo-%` } },
      attributes: ['amount'],
    });
    const alreadyCredited = fromMinor(earlier.reduce((s, e) => s + toMinor(e.amount), 0));
    // The card gets what is left after credit (the new credit back, or more credit given earlier).
    const cardBack = Math.min(position.held, Math.max(0, fromMinor(toMinor(leftover) - Math.max(toMinor(creditBack), toMinor(alreadyCredited)))));

    let done = 0;
    if (creditBack > 0) {
      const first = owed[0];
      const { created } = await credit.creditUnusedDiscount({
        customerId: first.customerId,
        bookingId,
        promotionId: first.promotionId,
        amount: creditBack,
        currency: first.currency, // the order's (its zone's), stored on the redemption
        description: `Credit back from order #${bookingId}: your offer${names ? ` (${names})` : ''} covered it`,
      });
      if (created) {
        done++;
        notifyDiscountCredit(first.customerId, bookingId, creditBack);
      }
    }
    if (cardBack > 0.009) {
      const r = await refunds.refundCardOverpayment(bookingId, {
        summary,
        // Worked out from what the card holds: refunds cardBack once, nothing on a re-run.
        offerLeftover: cardBack,
        reason: 'Offer discount on money paid at booking',
        why: 'the part of your offer that was already paid',
        stripeType: 'offer_leftover_refund',
        idempotencyKey: `offer-leftover-${bookingId}`,
        stripeMetadata: { promotionIds: owed.map((r) => r.promotionId).join(','), offerLeftover: leftover.toFixed(2) },
        emailLines: [{ label: `Offer discount${names ? ` (${names})` : ''} on money paid at booking`, amount: cardBack }],
      });
      if (r?.refunded > 0 && !r.replay) done++;
    }
    return done;
  } catch (err) {
    console.error(`[credit] booking ${bookingId}: offer leftover failed`, err.message);
    return 0;
  }
}

/**
 * Safety net for the job: settle holds of bookings that are paid or completed, and reverse
 * committed promotions of fully refunded bookings, in case a payment/refund path missed it.
 * (Holds of cancelled/refunded bookings are released by cleanupExpiredReservations.)
 */
async function settleClosedBookings({ limit = 200 } = {}) {
  const { sequelize } = Redemption;
  const [toSettle] = await sequelize.query(
    `SELECT DISTINCT r.bookingId FROM promotion_redemptions r
       JOIN bookings b ON b.id = r.bookingId
       LEFT JOIN billingDetails bd ON bd.bookingId = r.bookingId
     WHERE r.status = 'RESERVED' AND (bd.paymentStatus = 'Paid' OR b.bookingStatusId = :completed)
     LIMIT :limit`,
    { replacements: { completed: COMPLETED, limit } }
  );
  const [toReverse] = await sequelize.query(
    `SELECT DISTINCT r.bookingId FROM promotion_redemptions r
       JOIN bookings b ON b.id = r.bookingId
     WHERE r.status = 'COMMITTED' AND b.bookingStatusId = :refunded
     LIMIT :limit`,
    { replacements: { refunded: REFUNDED, limit } }
  );
  // Credit: holds of paid bookings to commit, of cancelled/refunded ones to release.
  const [creditToCommit] = await sequelize.query(
    `SELECT DISTINCT e.bookingId FROM customer_credit_entries e
       JOIN billingDetails bd ON bd.bookingId = e.bookingId
       JOIN bookings b ON b.id = e.bookingId
     WHERE e.type = 'SPEND' AND e.status = 'HELD' AND (bd.paymentStatus = 'Paid' OR b.bookingStatusId = :completed)
     LIMIT :limit`,
    { replacements: { completed: COMPLETED, limit } }
  );
  const [creditToRelease] = await sequelize.query(
    `SELECT DISTINCT e.bookingId FROM customer_credit_entries e
       JOIN bookings b ON b.id = e.bookingId
     WHERE e.type = 'SPEND' AND e.status = 'HELD' AND b.bookingStatusId IN (:closed)
     LIMIT :limit`,
    { replacements: { closed: [CANCELLED, REFUNDED], limit } }
  );
  // Cashback of completed, paid bookings not credited yet (a hook missed it).
  const [toCredit] = await sequelize.query(
    `SELECT DISTINCT r.bookingId FROM promotion_redemptions r
       JOIN bookings b ON b.id = r.bookingId
       LEFT JOIN customer_credit_entries e
         ON e.bookingId = r.bookingId AND e.promotionId = r.promotionId AND e.type = 'EARN'
     WHERE r.status = 'COMMITTED' AND r.cashbackAmount > 0 AND b.bookingStatusId = :completed AND e.id IS NULL
     LIMIT :limit`,
    { replacements: { completed: COMPLETED, limit } }
  );
  // Completed card orders whose offer leftover (paid at booking) was not handed back yet:
  // no credit back, no card refund and no queued refund retry for it.
  const [toDiscountCredit] = await sequelize.query(
    `SELECT DISTINCT r.bookingId FROM promotion_redemptions r
       JOIN bookings b ON b.id = r.bookingId
       JOIN promotions p ON p.id = r.promotionId
     WHERE r.status = 'COMMITTED' AND p.benefitType <> 'cashback'
       AND r.fullDiscountAmount IS NOT NULL AND r.fullDiscountAmount > COALESCE(r.discountAmount, 0)
       AND b.bookingStatusId = :completed AND LOWER(COALESCE(b.paymentType, '')) <> 'cash'
       AND NOT EXISTS (SELECT 1 FROM customer_credit_entries e
                        WHERE e.idempotencyKey LIKE CONCAT('discount-credit-booking-', r.bookingId, '-promo-%'))
       AND NOT EXISTS (SELECT 1 FROM booking_refunds f
                        WHERE f.bookingId = r.bookingId AND f.idempotencyKey LIKE 'offer-leftover-%')
       AND NOT EXISTS (SELECT 1 FROM refund_retries q
                        WHERE q.bookingId = r.bookingId AND q.payload LIKE '%offer-leftover-%')
     LIMIT :limit`,
    { replacements: { completed: COMPLETED, limit } }
  );
  // Refunded bookings whose cashback/credit was not handled yet.
  const [creditToRefund] = await sequelize.query(
    `SELECT DISTINCT e.bookingId FROM customer_credit_entries e
       JOIN bookings b ON b.id = e.bookingId
     WHERE b.bookingStatusId = :refunded
       AND (((e.type = 'EARN' OR (e.type = 'ADJUST' AND e.idempotencyKey LIKE 'discount-credit-%')) AND e.remainingAmount > 0
             AND NOT EXISTS (SELECT 1 FROM customer_credit_entries x WHERE x.idempotencyKey = CONCAT('reverse-lot-', e.id)))
         OR (e.type = 'SPEND' AND e.status = 'COMMITTED'
             AND NOT EXISTS (SELECT 1 FROM customer_credit_entries x WHERE x.idempotencyKey = CONCAT('restore-spend-', e.id))))
     LIMIT :limit`,
    { replacements: { refunded: REFUNDED, limit } }
  );

  let settled = 0;
  let reversed = 0;
  for (const { bookingId } of toSettle) {
    const r = await settleForBooking(bookingId);
    settled += r.committed + r.released;
  }
  for (const { bookingId } of toReverse) reversed += await reverseForBooking(bookingId, 'Booking refunded');
  for (const { bookingId } of creditToCommit) settled += await credit.commitForBooking(bookingId);
  for (const { bookingId } of creditToRelease) await credit.releaseForBooking(bookingId, 'Booking closed').catch(() => 0);
  let cashbackIssued = 0;
  for (const { bookingId } of toCredit) cashbackIssued += await issueCashbackForBooking(bookingId);
  for (const { bookingId } of toDiscountCredit) cashbackIssued += await issueDiscountCreditForBooking(bookingId);
  for (const { bookingId } of creditToRefund) {
    await credit.reverseCashbackForBooking(bookingId, 'Booking refunded').catch(() => 0);
    await credit.restoreSpendForBooking(bookingId, 'Booking refunded').catch(() => 0);
    reversed++;
  }
  const creditExpired = await credit.expireLots().catch(() => 0);
  return { settled, reversed, cashbackIssued, creditExpired };
}

// ─── Customer view (Phase 6) ────────────────────────────────────────────────

const CUSTOMER_MESSAGES = {
  holding: 'Your offer is saved. The discount comes off your invoice after inspection, up to the order value. Any unused part of the offer is not kept as credit.',
  applied: 'Your discount is on the invoice. Final once the invoice is paid.',
  paid: 'Discount applied to your paid invoice.',
  notApplied: 'Your offer did not apply to this invoice.',
  // Part (or all) of the discount is money already paid at booking: it comes back, it is not lost.
  backLater: 'Your discount is applied. The part already paid at booking goes back when the order is completed.',
  backDone: 'Your discount is applied. The part paid at booking went back when the order was completed.',
};


/**
 * What the customer (and agent) see about promotions on one booking: state + message,
 * each promotion's amount, and per item the original price, the discount and the price
 * after discount. Hidden/targeted promotions without a code are shown as "Special discount".
 */
async function customerPromotionSummary(bookingId) {
  const [holds, adjustments, lines, creditView, booking] = await Promise.all([
    Redemption.findAll({
      where: { bookingId, status: ['RESERVED', 'COMMITTED'] },
      include: [{ association: 'promotion', attributes: ['id', 'name', 'visibility', 'systemKey', 'benefitType', 'discountMode', 'discountValue', 'maxDiscountCap', 'minSubtotal', 'benefitConfig', 'currency', 'targetType', 'targetIds'] }],
      order: [['id', 'ASC']],
    }),
    OrderAdjustment.findAll({
      where: { bookingId, appliedBy: 'system', adjustmentClass: PROMOTION_ADJUSTMENT_CLASSES, reversedAt: null },
      attributes: ['promotionId', 'couponCode', 'lineType', 'lineItemId', 'amount'],
    }),
    invoiceLineItems(bookingId),
    bookingCreditView(bookingId),
    Booking.findByPk(bookingId, { attributes: ['id', 'paymentType', 'bookingStatusId'] }),
  ]);
  // A card order paid at booking: the part of a discount the bill could not take goes back once
  // the order is Completed (issueDiscountCreditForBooking). Not on cash, cancelled or refunded orders.
  const paysBackLater = booking && normalizePaymentType(booking.paymentType) !== 'cash'
    && ![CANCELLED, REFUNDED].includes(Number(booking.bookingStatusId));
  const completed = Number(booking?.bookingStatusId) === COMPLETED;
  const creditAtBooking = Number(creditView.creditUsed?.atBooking || 0) > 0;
  if (!holds.length && !adjustments.length) {
    // A refunded order's holds are reversed, but its cashback story still shows.
    const cashback = creditView.earned > 0
      ? cashbackView([], creditView, (await bookingCurrency(bookingId)).currencySymbol)
      : null;
    return { state: 'none', message: null, total: 0, promotions: [], lines: [], cashback, creditUsed: creditView.creditUsed };
  }

  const paid = holds.some((h) => h.status === 'COMMITTED');
  const discountByPromotion = new Map();
  const discountByLine = new Map();
  let totalMinor = 0;
  for (const a of adjustments) {
    const minor = Math.abs(toMinor(a.amount));
    totalMinor += minor;
    discountByPromotion.set(Number(a.promotionId), (discountByPromotion.get(Number(a.promotionId)) || 0) + minor);
    if (a.lineItemId != null && ['subCategory', 'addon', 'service'].includes(a.lineType)) {
      const key = `${a.lineType}:${a.lineItemId}`;
      discountByLine.set(key, (discountByLine.get(key) || 0) + minor);
    }
  }
  const state = paid ? 'paid' : totalMinor > 0 ? 'applied' : 'holding';

  const ITEM_BENEFITS = ['item_discount', 'category_discount', 'service_discount', 'bundle'];
  const billSymbol = paysBackLater ? (await bookingCurrency(bookingId)).currencySymbol : '';
  const nameMap = await targetNamesByPromotion(holds.map((h) => h.promotion).filter(Boolean));
  const promotions = holds.map((h) => {
    const p = h.promotion;
    const shown = p && (h.couponCode || ['public', 'private_code'].includes(p.visibility) || p.systemKey === 'referral');
    const benefitType = p?.benefitType || null;
    const amountMinor = discountByPromotion.get(Number(h.promotionId)) || 0;
    // Priced on the invoice (discountAmount written) — null while only held at booking.
    const priced = h.status === 'COMMITTED' || h.discountAmount != null;
    // Of the full discount, what was already paid at booking and comes back after completion.
    const backMinor = paysBackLater && priced && benefitType !== 'cashback' && h.fullDiscountAmount != null
      ? Math.max(0, toMinor(h.fullDiscountAmount) - amountMinor) : 0;
    const applied = priced ? (h.status === 'COMMITTED' || amountMinor > 0 || backMinor > 0 || Number(h.cashbackAmount) > 0) : null;
    const offerLabel = p ? buildOfferLabel(p, null, nameMap.get(Number(p.id))) : null;
    let label = offerLabel;
    if (backMinor > 0) {
      const sym = billSymbol;
      const back = `${sym}${fromMinor(backMinor).toFixed(2)}`;
      const where = creditAtBooking ? 'to your card or credit' : 'to your card';
      const onBill = amountMinor > 0 ? `${sym}${fromMinor(amountMinor).toFixed(2)} off this bill. ` : '';
      const note = completed
        ? `${onBill}${back} was already paid at booking, so it went back ${where}.`
        : `${onBill}${back} was already paid at booking, so it goes back ${where} when the order is completed.`;
      label = offerLabel ? `${offerLabel}. ${note}` : note;
    }
    return {
      promotionId: Number(h.promotionId),
      name: shown ? customerPromotionName(p) : 'Special discount',
      label,
      couponCode: h.couponCode || null,
      status: h.status === 'COMMITTED' ? 'paid' : 'holding',
      // The whole discount the customer gets: on this bill + paid back after completion.
      amount: fromMinor(amountMinor + backMinor),
      // New fields: of `amount`, what is on this bill and what goes back after completion.
      onBill: fromMinor(amountMinor),
      paidBack: fromMinor(backMinor),
      benefitType,
      scope: benefitType === 'cashback' ? 'cashback'
        : ITEM_BENEFITS.includes(benefitType) ? 'item'
        : benefitType === 'free_delivery' || benefitType === 'delivery_discount' ? 'delivery'
        : 'basket',
      cashback: Number(h.cashbackAmount) > 0 ? Number(h.cashbackAmount) : 0,
      // New fields (older apps ignore them): true/false once the invoice is priced, else null.
      applied,
      notAppliedReason: applied === false ? (h.reason || NOT_APPLIED_DEFAULT) : null,
    };
  });
  const noneApplied = promotions.length > 0 && promotions.every((p) => p.applied === false);
  const anyBack = promotions.some((p) => p.paidBack > 0);

  // Group the invoice lines by item so each item shows original → after discount.
  // A basket offer lists every line (the saving is shared across the order). A service,
  // category or item offer lists only the lines it changed. A line priced for a whole
  // service (no item, e.g. an un-itemised alteration) is lineType "service".
  const itemOriginal = new Map();
  for (const li of lines) {
    const key = li.addonId ? `addon:${li.addonId}`
      : li.subCategoryId ? `subCategory:${li.subCategoryId}`
      : li.serviceId ? `service:${li.serviceId}` : null;
    if (!key) continue;
    const lineType = li.addonId ? 'addon' : li.subCategoryId ? 'item' : 'service';
    const row = itemOriginal.get(key) || { lineType, itemId: li.addonId || li.subCategoryId || li.serviceId, qty: 0, originalMinor: 0 };
    row.qty += li.qty;
    row.originalMinor += toMinor(li.price) * li.qty;
    itemOriginal.set(key, row);
  }
  const catalogNames = await lineItemNames([...itemOriginal.keys()].map((key) => {
    const split = key.indexOf(':');
    return { lineType: key.slice(0, split), lineItemId: Number(key.slice(split + 1)) };
  }));
  const lineView = [...itemOriginal.entries()].map(([key, r]) => {
    const discountMinor = Math.min(discountByLine.get(key) || 0, r.originalMinor);
    const split = key.indexOf(':');
    return {
      lineType: r.lineType,
      itemId: r.itemId,
      name: displayLineName(key.slice(0, split), r.itemId, catalogNames),
      quantity: r.qty,
      originalAmount: fromMinor(r.originalMinor),
      discount: fromMinor(discountMinor),
      finalAmount: fromMinor(r.originalMinor - discountMinor),
    };
  });
  // A service, category or item offer only changed some lines. Listing the
  // untouched lines makes it look like the whole order was discounted.
  const moneyPromos = promotions.filter((p) => p.scope !== 'cashback' && p.amount > 0);
  const targetedOnly = moneyPromos.length > 0 && moneyPromos.every((p) => p.scope === 'item');
  const shownLines = targetedOnly ? lineView.filter((l) => l.discount > 0) : lineView;

  const cashbackHolds = holds.filter((h) => h.promotion?.benefitType === 'cashback');
  const cashback = cashbackHolds.length
    ? cashbackView(cashbackHolds, creditView, (await bookingCurrency(bookingId)).currencySymbol)
    : null;
  const onlyCashback = cashbackHolds.length === holds.length && !totalMinor;
  return {
    state,
    message: onlyCashback ? cashback.message
      : noneApplied ? CUSTOMER_MESSAGES.notApplied
      : anyBack ? (completed ? CUSTOMER_MESSAGES.backDone : CUSTOMER_MESSAGES.backLater)
      : CUSTOMER_MESSAGES[state],
    total: fromMinor(totalMinor),
    promotions,
    lines: shownLines,
    linesNote: targetedOnly ? 'Only these items. The rest of the order is full price.' : null,
    cashback,
    creditUsed: creditView.creditUsed,
  };
}

/** Credit movements of one booking: credit used to pay it, cashback it earned. */
async function bookingCreditView(bookingId) {
  const rows = await CreditEntry.findAll({ where: { bookingId }, attributes: ['type', 'status', 'amount', 'purpose'] });
  const sum = (list) => fromMinor(list.reduce((t, e) => t + Math.abs(toMinor(e.amount)), 0));
  const spends = rows.filter((e) => e.type === 'SPEND' && ['HELD', 'COMMITTED'].includes(e.status));
  const releasedAtBooking = sum(rows.filter((e) => e.type === 'SPEND' && e.purpose === 'PREPAID' && e.status === 'RELEASED'));
  const heldAtBooking = sum(spends.filter((e) => e.purpose === 'PREPAID'));
  let returned = sum(rows.filter((e) => e.type === 'RESTORE'));
  if (releasedAtBooking > 0) {
    // A cancelled order gave its booking credit back (a new split on a live order is not that).
    const [b, bill] = await Promise.all([
      Booking.findByPk(bookingId, { attributes: ['bookingStatusId'] }),
      BillingDetails.findOne({ where: { bookingId }, attributes: ['creditAtBooking'] }),
    ]);
    if (Number(b?.bookingStatusId) === 19) {
      returned = roundMoney(returned + Math.max(0, Number(bill?.creditAtBooking || 0) - heldAtBooking));
    }
  }
  return {
    creditUsed: spends.length || returned > 0
      ? {
        amount: sum(spends),
        status: spends.some((e) => e.status === 'COMMITTED') ? 'paid' : 'held',
        // Of `amount`: what paid part of the booking payment, and what came off the invoice.
        atBooking: heldAtBooking,
        onInvoice: sum(spends.filter((e) => e.purpose !== 'PREPAID')),
        // Given back as credit (order cancelled or fully refunded).
        returned,
      }
      : null,
    earned: sum(rows.filter((e) => e.type === 'EARN')),
    takenBack: rows.some((e) => e.type === 'REVERSE'),
  };
}

/**
 * Cashback on a booking: pending until delivery, then credited (or taken back on refund).
 * [sym]: the booking's currency symbol (its zone's).
 */
function cashbackView(cashbackHolds, creditView, sym) {
  const priced = fromMinor(cashbackHolds.reduce((t, h) => t + toMinor(h.cashbackAmount || 0), 0));
  if (creditView.takenBack) {
    return {
      amount: creditView.earned,
      status: 'taken_back',
      message: `${sym}${creditView.earned.toFixed(2)} cashback was taken back because the order was refunded.`,
    };
  }
  if (creditView.earned > 0) {
    return { amount: creditView.earned, status: 'credited', message: `${sym}${creditView.earned.toFixed(2)} cashback was added to your credit.` };
  }
  return {
    amount: priced,
    status: 'pending',
    message: priced > 0
      ? `${sym}${priced.toFixed(2)} cashback will be added to your credit after delivery.`
      : 'Cashback is worked out on your final invoice and added to your credit after delivery.',
  };
}

/**
 * Compact promotion snapshot for Stripe PaymentIntent description / metadata.
 * Safe to call on every charge path; returns hasPromotion=false when none apply.
 */
async function stripePromoSnapshot(bookingId) {
  const empty = {
    hasPromotion: false,
    promotionIds: '',
    promotionNames: '',
    couponCodes: '',
    discountAmount: 0,
    cashbackAmount: 0,
    creditUsed: 0,
    promotionStatus: '',
  };
  if (!bookingId) return empty;
  try {
    const [holds, discountAmount, creditView] = await Promise.all([
      Redemption.findAll({
        where: { bookingId, status: ['RESERVED', 'COMMITTED'] },
        include: [{ association: 'promotion', attributes: ['id', 'name', 'visibility', 'systemKey'] }],
        order: [['id', 'ASC']],
        attributes: ['promotionId', 'couponCode', 'discountAmount', 'cashbackAmount', 'status'],
      }),
      storedPromotionDiscount(bookingId),
      bookingCreditView(bookingId),
    ]);
    const creditUsed = Number(creditView.creditUsed?.amount) || 0;
    if (!holds.length && !(discountAmount > 0) && !(creditUsed > 0)) {
      return empty;
    }

    const ids = [];
    const names = [];
    const codes = [];
    let cashbackAmount = 0;
    let hasCommitted = false;
    let hasReserved = false;
    for (const h of holds) {
      const id = Number(h.promotionId);
      if (Number.isFinite(id) && !ids.includes(id)) ids.push(id);
      const shown =
        h.promotion &&
        (h.couponCode || ['public', 'private_code'].includes(h.promotion.visibility) || h.promotion.systemKey === 'referral');
      const name = shown ? customerPromotionName(h.promotion) : h.promotion ? 'Special discount' : null;
      if (name && !names.includes(name)) names.push(name);
      const code = normalizeCode(h.couponCode);
      if (code && !codes.includes(code)) codes.push(code);
      cashbackAmount += Number(h.cashbackAmount) || 0;
      if (h.status === 'COMMITTED') hasCommitted = true;
      if (h.status === 'RESERVED') hasReserved = true;
    }

    const promotionStatus = hasCommitted
      ? 'committed'
      : hasReserved
        ? discountAmount > 0
          ? 'applied'
          : 'holding'
        : discountAmount > 0 || creditUsed > 0
          ? 'applied'
          : '';

    return {
      hasPromotion: true,
      promotionIds: ids.join(','),
      promotionNames: names.join(' | ').slice(0, 480),
      couponCodes: codes.join(','),
      discountAmount: roundMoney(discountAmount),
      cashbackAmount: roundMoney(cashbackAmount),
      creditUsed: roundMoney(creditUsed),
      promotionStatus,
    };
  } catch (err) {
    console.error(`[promotions] stripePromoSnapshot booking ${bookingId} failed:`, err.message);
    return empty;
  }
}

// ─── Admin (Phase 5) ────────────────────────────────────────────────────────

/**
 * Admin takes a promotion off an unpaid order: its hold is released, the invoice is
 * re-priced on the next pricing, and the action is audited. A paid order cannot lose a
 * promotion this way: the money has moved, so it needs a refund.
 */
async function removeFromBooking(bookingId, promotionId, { actorId = null, reason = '' } = {}) {
  const rows = await Redemption.findAll({ where: { bookingId, promotionId, status: ['RESERVED', 'COMMITTED'] } });
  if (!rows.length) throw new NotFoundError('This promotion is not on this order');
  if (rows.some((r) => r.status === 'COMMITTED')) {
    throw new ValidationError('This order is already paid. Issue a refund instead of removing the promotion.');
  }
  const given = String(reason || '').trim().slice(0, 400);
  const why = given || 'Removed by admin';
  for (const r of rows) await ledger.releaseRedemption(r.id, given ? `Removed by admin: ${given}` : why);
  await AuditLog.create({
    entityType: 'redemption',
    entityId: rows[0].id,
    action: 'removed_from_order',
    actorId,
    actorType: 'admin',
    reason: why,
    newValue: { bookingId: Number(bookingId), promotionId: Number(promotionId) },
  }).catch((err) => console.error('[promotions] audit write failed', err.message));
  return { removed: rows.length };
}

module.exports = {
  referralCheckoutOffer,
  customerPromotionSummary,
  assertLegacyCodeAllowed,
  removeFromBooking,
  isPromotionCode,
  usesPromotionCode,
  validateCodeForCheckout,
  attachAtBooking,
  applyCreditAtBooking,
  quoteCreditAtBooking,
  releaseForBooking,
  priceAtInvoice,
  priceCreditAtInvoice,
  issueCashbackForBooking,
  issueDiscountCreditForBooking,
  leftoverCreditBack,
  settleForBooking,
  reverseForBooking,
  settleClosedBookings,
  storedPromotionDiscount,
  invoiceLineItems,
  invoicePricingContext,
  capApplied,
  stripePromoSnapshot,
};
