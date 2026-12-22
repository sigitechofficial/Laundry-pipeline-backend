'use strict';

/**
 * An admin adds a Promotions code to an order that is already booked (Edit order).
 *
 * The code is checked the way checkout checks it (code live now, the customer's limits,
 * the offer's area, the services it is for) and then priced on the order's real items the
 * way the invoice prices it (as of the booking), so the admin sees what it gives before
 * anything is saved. Adding it holds the promotion on the booking like a checkout code;
 * the bill is re-priced by the caller and the shop app, customer app and website show it
 * from the same promotion summary as any other code.
 *
 * Rules:
 * - Unpaid orders only (a paid bill needs a refund instead), never completed, cancelled
 *   or refunded ones, and only where Promotions run at checkout (zone flag).
 * - One code per order, like checkout: another code has to be removed first.
 * - The same offer is never held twice on one order (by code or automatically).
 * - A code for some services or items only is refused when the order has none of them,
 *   and any code that would give nothing on the order's items is refused with the reason.
 */

const {
  booking: Booking,
  billingDetails: BillingDetails,
  promotionRedemption: Redemption,
  promotionAuditLog: AuditLog,
  couponRedemption: CouponRedemption,
  categories: Categories,
  service: Service,
  addOnServices: AddOnServices,
  sequelize,
} = require('../../models');
const { ValidationError, NotFoundError } = require('../../middlewares/universalErrorHandler');
const { COMPLETED, CANCELLED, REFUNDED } = require('../../constants/bookingStatusIds');
const { isPromotionsCheckoutEnabled } = require('./checkoutFlag');
const {
  validateCouponCodes, evaluateBookingEligibility, evaluatePromotions, loadHeldPromotions,
  targetNamesByPromotion, buildOfferLabel, REQUIRED_ITEM_RULES,
} = require('./promotionEngine');
const { buildPromotionContext } = require('./contextBuilder');
const { holdEstimateMinor } = require('./benefitHandlers');
const { fromMinor } = require('./moneyUtils');
const { categoryIdsToLookUp, missingService } = require('./serviceFit');
const ledger = require('./redemptionService');
const { getLineQuantity, getUnitCategoryCharge, resolveServiceLinesFromPayload } = require('../../utils/invoiceLineTotals');
const { bookingCurrency } = require('../../utils/zoneCurrency');

const normalizeCode = (code) => String(code ?? '').trim().toUpperCase();
const HELD = ['RESERVED', 'COMMITTED'];
const CLOSED_STATUSES = [COMPLETED, CANCELLED, REFUNDED];

/** Limits that are counted now (not as of the booking): the hold takes one use. */
const LIMIT_CODES = [
  'PROMOTION_PER_CUSTOMER_LIMIT', 'PROMOTION_DAILY_LIMIT', 'PROMOTION_WEEKLY_LIMIT',
  'PROMOTION_USAGE_EXHAUSTED', 'PROMOTION_BUDGET_EXHAUSTED',
];

const listOf = (items) => {
  const xs = (items || []).filter(Boolean);
  return xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} or ${xs[xs.length - 1]}`;
};

/** Code problems (validateCouponCodes / reserveRedemption) in admin words. */
function codeProblem(code, errCode, fallback) {
  const c = `"${code}"`;
  switch (errCode) {
    case 'INVALID_CODE':
    case 'COUPON_INVALID':
      return `Code ${c} does not exist or is switched off.`;
    case 'NOT_YET_ACTIVE':
      return `Code ${c} is not active yet.`;
    case 'EXPIRED':
    case 'COUPON_EXPIRED':
      return `Code ${c} has expired.`;
    case 'PROMOTION_NOT_ACTIVE':
    case 'PROMOTION_NOT_FOUND':
      return `Code ${c} is not available right now (its offer is paused, ended or not started yet).`;
    case 'WRONG_ZONE':
      return `Code ${c} is not valid in this order's area.`;
    case 'NOT_YOUR_CODE':
    case 'COUPON_NOT_YOUR_CODE':
      return `Code ${c} belongs to another customer.`;
    case 'USAGE_EXHAUSTED':
    case 'COUPON_USAGE_EXHAUSTED':
    case 'PROMOTION_USAGE_EXHAUSTED':
      return `Code ${c} has been fully used (no uses left).`;
    case 'ALREADY_USED':
    case 'COUPON_ALREADY_USED':
    case 'PROMOTION_PER_CUSTOMER_LIMIT':
      return `This customer has already used code ${c} as many times as it allows.`;
    case 'PROMOTION_DAILY_LIMIT':
      return `This customer has reached today's limit for code ${c}.`;
    case 'PROMOTION_WEEKLY_LIMIT':
      return `This customer has reached this week's limit for code ${c}.`;
    case 'PROMOTION_BUDGET_EXHAUSTED':
      return `Code ${c} cannot be used: its offer has no budget left.`;
    default:
      return fallback || `Code ${c} cannot be used on this order.`;
  }
}

/** Why the engine gave nothing, in admin words (judged as of the booking). */
function notAppliedProblem(code, reason, promo) {
  const c = `"${code}"`;
  if (!reason) return `Code ${c} gives no discount on the items on this order.`;
  if (REQUIRED_ITEM_RULES.includes(reason.type) && promo?.requiredItemNames?.length) {
    return `Code ${c} needs ${listOf(promo.requiredItemNames)} on the order. Add it first.`;
  }
  switch (reason.code || reason.type) {
    case 'PROMOTION_FIRST_ORDER_ONLY':
    case 'FIRST_ORDER':
      return `Code ${c} is only for a customer's first order, and this is not their first order.`;
    case 'PROMOTION_FIRST_ORDERS_ONLY':
    case 'ORDER_COUNT':
      return `Code ${c} is only for a customer's first orders: ${reason.reason}.`;
    case 'PROMOTION_OUTSIDE_SCHEDULE':
    case 'SCHEDULE':
    case 'BOOKING_TIME':
      return `Code ${c} only works for orders booked on certain days or times, and this order was booked outside them.`;
    case 'PAYMENT_METHOD':
      return `Code ${c} is not for this order's payment method.`;
    case 'COLLECTION_DAY':
    case 'DELIVERY_DAY':
      return `Code ${c} is not for this order's collection or delivery day.`;
    case 'PROMOTION_MIN_SPEND_NOT_MET':
    case 'PROMOTION_MAX_SPEND_EXCEEDED':
    case 'PROMOTION_MIN_QUANTITY_NOT_MET':
      return `Code ${c} does not apply yet: ${reason.reason}.`;
    default:
      return `Code ${c} cannot be used on this order: ${reason.reason || 'it does not apply to these items'}.`;
  }
}

/**
 * Edit-order lines (the admin's unsaved services payload) in engine form, priced the way
 * syncInvoiceDraftServiceLines will save them: the line's own price, a new item at the
 * zone's price, add-ons at the zone's add-on price.
 */
async function linesFromServices(zoneId, services) {
  const zoneCatalogService = require('../Admin/zoneCatalogService');
  const addOnPrices = new Map();
  const addOnPrice = async (id) => {
    if (addOnPrices.has(id)) return addOnPrices.get(id);
    let price = 0;
    try {
      price = getUnitCategoryCharge((await zoneCatalogService.resolvePrice(zoneId, { addOnServiceId: id })).price);
    } catch {
      const row = await AddOnServices.findByPk(id, { attributes: ['id', 'price'] });
      price = getUnitCategoryCharge(row?.price);
    }
    addOnPrices.set(id, price);
    return price;
  };

  const lines = [];
  for (const s of Array.isArray(services) ? services : []) {
    if (!s || s.status === false) continue;
    const qtyRaw = Number(s.items);
    if (Number.isFinite(qtyRaw) && qtyRaw <= 0) continue;
    const ids = {
      serviceId: s.serviceId != null ? Number(s.serviceId) : null,
      categoryId: s.categoryId != null ? Number(s.categoryId) : null,
    };
    const subCategoryId = s.subCategoryId != null ? Number(s.subCategoryId) : null;
    let price = getUnitCategoryCharge(s.categoryCharge);
    if (!s.id && subCategoryId) {
      try {
        price = getUnitCategoryCharge((await zoneCatalogService.resolvePrice(zoneId, { subCategoryId })).price);
      } catch { /* keep the payload price, as the save does */ }
    }
    lines.push({ ...ids, subCategoryId, addonId: null, price, qty: getLineQuantity(s.items) });
    for (const line of resolveServiceLinesFromPayload(s)) {
      for (const a of line.addOns || []) {
        lines.push({
          ...ids,
          subCategoryId: null,
          addonId: Number(a.addOnServiceId),
          parentSubCategoryId: subCategoryId,
          price: await addOnPrice(Number(a.addOnServiceId)),
          qty: getLineQuantity(a.items),
        });
      }
    }
  }
  return lines;
}

async function loadBooking(bookingId) {
  const b = await Booking.findByPk(bookingId, {
    attributes: ['id', 'customerId', 'zoneId', 'paymentType', 'createdAt', 'collectionDate', 'deliveryDate', 'bookingStatusId'],
  });
  if (!b) throw new NotFoundError('Order not found');
  return b;
}

/** Order-level reasons no code can be added, or null. */
async function orderProblem(b) {
  if (CLOSED_STATUSES.includes(Number(b.bookingStatusId))) {
    return 'This order is completed, cancelled or refunded, so a code cannot be added.';
  }
  if (!isPromotionsCheckoutEnabled(b.zoneId)) {
    return 'Promotions are switched off for this order\'s area, so a code cannot be added.';
  }
  const [paidHold, billing, legacy] = await Promise.all([
    Redemption.count({ where: { bookingId: b.id, status: 'COMMITTED' } }),
    BillingDetails.findOne({ where: { bookingId: b.id }, attributes: ['paymentStatus'] }),
    CouponRedemption ? CouponRedemption.count({ where: { bookingId: b.id } }) : 0,
  ]);
  if (paidHold || String(billing?.paymentStatus || '').toLowerCase() === 'paid') {
    return 'This order\'s bill is already paid, so a code cannot be added. Give a refund instead.';
  }
  if (legacy) return 'This order already has an old-style coupon, so a Promotions code cannot be added too.';
  return null;
}

/** Why this order can take no code at all (paid, closed, promotions off), or null. */
const codeBlockedReason = async (bookingId) => orderProblem(await loadBooking(bookingId));

/**
 * Check a code against one order. Nothing is saved.
 * @param {number} bookingId
 * @param {string} rawCode
 * @param {{ services?: Array }} [opts] services = the edit page's unsaved lines (else the saved ones)
 * @returns {Promise<{ ok: boolean, message: string, code: string, promotionId?: number,
 *   name?: string, label?: string, amount?: number, replaces?: Array<{promotionId:number,name:string}>, promotion?: object }>}
 */
async function previewCodeForBooking(bookingId, rawCode, { services } = {}) {
  const code = normalizeCode(rawCode);
  const no = (message) => ({ ok: false, code, message });
  if (!code) return no('Enter a code.');
  const b = await loadBooking(bookingId);
  const blocked = await orderProblem(b);
  if (blocked) return no(blocked);

  // The code itself, live now, for this customer and area.
  const now = new Date();
  const { valid, errors } = await validateCouponCodes([code], {
    customerId: b.customerId, zoneId: b.zoneId, now, excludeBookingId: b.id,
  });
  if (errors.length) return no(codeProblem(code, errors[0].error, errors[0].message));
  const codeRow = [...valid.values()][0];
  const promotionId = Number(codeRow.promotionId);

  // One code per order; the same offer never twice.
  const holds = await Redemption.findAll({
    where: { bookingId: b.id, status: HELD },
    include: [{ association: 'promotion', attributes: ['id', 'name'] }],
    order: [['id', 'ASC']],
  });
  const same = holds.find((h) => Number(h.promotionId) === promotionId);
  if (same) {
    return no(same.couponCode
      ? `Code ${same.couponCode} for this offer is already on this order. It is not added again.`
      : `This offer is already on this order automatically. It is not added again.`);
  }
  const otherCode = holds.find((h) => h.couponCode);
  if (otherCode) {
    return no(`This order already has code ${otherCode.couponCode}. An order takes one code: remove ${otherCode.couponCode} first to use ${code}.`);
  }

  // Limits and budget, counted now (the hold takes a use).
  const context = await buildPromotionContext({
    zoneId: b.zoneId, customerId: b.customerId, couponCodes: [code],
    paymentMethod: b.paymentType || null, collectionDate: b.collectionDate, deliveryDate: b.deliveryDate,
    customerAsOf: { excludeBookingId: b.id },
  });
  const { rejected } = await evaluateBookingEligibility(context);
  const limit = rejected
    .filter((r) => Number(r.promotion.id) === promotionId)
    .flatMap((r) => r.reasons || [])
    .find((x) => LIMIT_CODES.includes(x.code));
  if (limit) return no(codeProblem(code, limit.code, limit.reason));

  // Priced on the order's items as the invoice will price it, with the offers it already holds.
  const lineItems = Array.isArray(services) && services.length
    ? await linesFromServices(b.zoneId, services)
    : await require('./bookingPromotionService').invoiceLineItems(b.id);
  const heldIds = [...new Set(holds.map((h) => Number(h.promotionId)))];
  const promotions = await loadHeldPromotions([...heldIds, promotionId], b.zoneId);
  const promo = promotions.find((p) => Number(p.id) === promotionId);
  if (!promo) return no(codeProblem(code, 'WRONG_ZONE'));
  const names = await targetNamesByPromotion(promotions);

  // A code for some services only, on an order without them.
  const serviceIds = [...new Set(lineItems.map((l) => l.serviceId).filter((n) => n > 0))];
  const categoryIds = categoryIdsToLookUp(promo);
  const categoryServiceIds = new Map();
  if (categoryIds.length) {
    const rows = await Categories.findAll({ where: { id: categoryIds }, attributes: ['id', 'serviceId'] });
    for (const r of rows) categoryServiceIds.set(Number(r.id), Number(r.serviceId));
  }
  const missing = missingService(promo, serviceIds, categoryServiceIds);
  if (missing) {
    const rows = await Service.findAll({ where: { id: missing.serviceIds }, attributes: ['id', 'name'] });
    const what = listOf(rows.map((r) => r.name)) || 'a service this code covers';
    return no(missing.kind === 'required'
      ? `Code "${code}" is only for orders that include ${what}. Add ${what} first.`
      : `Code "${code}" is for ${what} only, and this order has no ${what} items. Add them first.`);
  }
  if (!lineItems.length) return no(`This order has no items yet. Add the items first, then the code.`);

  const coupons = new Map(holds.filter((h) => h.couponCodeId).map((h) => [Number(h.promotionId), { id: h.couponCodeId, code: h.couponCode }]));
  coupons.set(promotionId, { id: codeRow.id, code });
  const pricingContext = await require('./bookingPromotionService').invoicePricingContext(b, lineItems);
  const result = await evaluatePromotions(pricingContext, { promotions, coupons });
  const mine = result.applied.find((a) => Number(a.promotionId) === promotionId);
  const label = buildOfferLabel(promo, null, names.get(promotionId));
  if (!mine || !(mine.totalSavingMinor > 0 || mine.cashbackMinor > 0)) {
    const why = (result.rejected || []).find((r) => Number(r.promotionId) === promotionId);
    const first = why?.reasons?.find((x) => x?.reason) || null;
    if (first?.code === 'PROMOTION_NOT_COMBINABLE' || first?.type === 'STACKING') {
      return no(`Code "${code}" does not combine with the offer already on this order, which gives more. It is not added.`);
    }
    // An item / category / service offer whose items are not on the order.
    const targets = names.get(promotionId) || [];
    if ((!first || first.code === 'PROMOTION_NO_BENEFIT') && targets.length) {
      const what = listOf(targets);
      return no(`Code "${code}" is for ${what} only, and this order has none. Add ${what} first.`);
    }
    return no(notAppliedProblem(code, first, promo));
  }

  // Offers already on the order that this code pushes out (they do not combine).
  const before = new Set(heldIds);
  const replaces = [...before]
    .filter((id) => !result.applied.some((a) => Number(a.promotionId) === id))
    .map((id) => ({ promotionId: id, name: holds.find((h) => Number(h.promotionId) === id)?.promotion?.name || `Promotion #${id}` }));

  const amount = fromMinor(mine.totalSavingMinor || 0);
  const cashback = fromMinor(mine.cashbackMinor || 0);
  const { currencySymbol: sym = '' } = await bookingCurrency(b.id).catch(() => ({}));
  const what = promo.benefitType === 'cashback' ? `${sym}${cashback.toFixed(2)} cashback` : `${sym}${amount.toFixed(2)} off`;
  return {
    ok: true,
    code,
    promotionId,
    name: promo.name,
    label,
    amount,
    cashback,
    replaces,
    message: `${label}. About ${what} on this order's items; the bill shows the final amount.`
      + (replaces.length ? ` It replaces ${listOf(replaces.map((r) => r.name))}, which does not combine with it.` : ''),
    promotion: promo,
    codeRow,
  };
}

/**
 * Check the code and hold it on the order. The caller re-prices the bill.
 * @returns {Promise<{ added: true, code, promotionId, name, label, amount, message }>}
 * @throws ValidationError with the admin message when the code cannot be added
 */
async function addCodeToBooking(bookingId, rawCode, { services, actorId = null } = {}) {
  const preview = await previewCodeForBooking(bookingId, rawCode, { services });
  if (!preview.ok) throw new ValidationError(preview.message);
  const b = await loadBooking(bookingId);
  const { code, promotionId, promotion } = preview;

  let row;
  try {
    row = await sequelize.transaction(async (t) => {
      // One admin at a time per order: re-check under the booking's lock.
      await sequelize.query('SELECT id FROM bookings WHERE id = ? FOR UPDATE', { replacements: [b.id], transaction: t });
      const holds = await Redemption.findAll({ where: { bookingId: b.id, status: HELD }, transaction: t });
      if (holds.some((h) => Number(h.promotionId) === promotionId)) {
        throw new ValidationError(`Code ${code} is already on this order. It is not added again.`);
      }
      const other = holds.find((h) => h.couponCode);
      if (other) throw new ValidationError(`This order already has code ${other.couponCode}. Remove it first to use ${code}.`);
      return ledger.reserveRedemption({
        promotionId,
        customerId: b.customerId,
        couponCode: code,
        zoneId: b.zoneId,
        bookingId: b.id,
        estimatedAmount: fromMinor(holdEstimateMinor(promotion, null, null)),
        // Unique per add: a code removed earlier can be added again.
        idempotencyKey: `${ledger.bookingReservationKey(b.id, promotionId)}-admin-${Date.now()}`,
      }, t);
    });
  } catch (err) {
    if (err instanceof ledger.RedemptionError) throw new ValidationError(codeProblem(code, err.code, err.message));
    throw err;
  }

  await AuditLog.create({
    entityType: 'redemption',
    entityId: row.id,
    action: 'added_to_order',
    actorId,
    actorType: 'admin',
    reason: `Code ${code} added to order by admin`,
    newValue: { bookingId: Number(b.id), promotionId, couponCode: code },
  }).catch((err) => console.error('[promotions] audit write failed', err.message));

  return {
    added: true,
    redemptionId: row.id,
    code,
    promotionId,
    name: preview.name,
    label: preview.label,
    amount: preview.amount,
    message: `Code ${code} added: ${preview.label}.`,
  };
}

/** Edit order failed after the code was held: give the hold back and say so in the audit log. */
async function undoAddedCode(added, { actorId = null, reason = 'Order edit failed, code not added' } = {}) {
  if (!added?.redemptionId) return;
  await ledger.releaseRedemption(added.redemptionId, reason);
  await AuditLog.create({
    entityType: 'redemption',
    entityId: added.redemptionId,
    action: 'removed_from_order',
    actorId,
    actorType: 'admin',
    reason,
    newValue: { promotionId: added.promotionId, couponCode: added.code },
  }).catch((err) => console.error('[promotions] audit write failed', err.message));
}

module.exports = {
  loadBooking,
  orderProblem,
  codeBlockedReason,
  undoAddedCode,
  previewCodeForBooking,
  addCodeToBooking,
  linesFromServices,
  codeProblem,
  notAppliedProblem,
};
