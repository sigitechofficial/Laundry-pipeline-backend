'use strict';

/**
 * Compensation given from a support ticket: the rules, with no database (unit tested in
 * tests/supportCompensation.test.js).
 *
 * Kinds
 *   customer  refund_card  refund on the ticket's order, to the card (existing admin refund service)
 *             refund_cash  refund on the ticket's order, cash the shop hands back (same service)
 *             credit       account credit (customer credit ledger, ADJUST lot)
 *             coupon       a coupon code only this customer can use (promotions engine)
 *   shop      shop_credit  credit on the shop's settlement (admin settlement adjustment)
 *
 * Who pays (customer kinds): shop | platform | both. The shop's share is taken off the shop's
 * earnings with an admin settlement debit on its wallet; the platform's share is a cost only.
 * A shop's own compensation is always paid by the platform.
 *
 * Money flow (S = the shop's share, A = the amount, K = commission the refund service claws back)
 *   credit      customer +A credit. Shop wallet: debit S (net position −S). Platform cost A − S.
 *   refund_*    customer gets A back (Stripe or cash). The refund service claws back K from the
 *               shop. Balancing adjustment S − K: a debit when S > K, a credit when S < K, so
 *               the shop's final cost is exactly S and the platform's A − S.
 *   coupon      nothing moves now. Each order that uses the code: the shop pays pct% of that
 *               order's discount (debit at redemption, credited back if the order is fully
 *               refunded); the platform the rest (discounts never lower shop commission).
 *   shop_credit shop wallet: credit A (net position +A). Platform cost A.
 */

const { ValidationError } = require('../../middlewares/universalErrorHandler');

const KIND = Object.freeze({
  REFUND_CARD: 'refund_card',
  REFUND_CASH: 'refund_cash',
  CREDIT: 'credit',
  COUPON: 'coupon',
  SHOP_CREDIT: 'shop_credit',
});
const KINDS = Object.freeze(Object.values(KIND));
const CUSTOMER_KINDS = Object.freeze([KIND.REFUND_CARD, KIND.REFUND_CASH, KIND.CREDIT, KIND.COUPON]);
const SHOP_KINDS = Object.freeze([KIND.SHOP_CREDIT]);
const REFUND_KINDS = Object.freeze([KIND.REFUND_CARD, KIND.REFUND_CASH]);
const PAYERS = Object.freeze(['shop', 'platform', 'both']);

const KIND_LABELS = Object.freeze({
  refund_card: 'Refund to card',
  refund_cash: 'Cash refund',
  credit: 'Account credit',
  coupon: 'Coupon',
  shop_credit: 'Shop credit',
});

const MAX_NOTE = 500;
const COUPON_CODE_RE = /^[A-Z0-9_-]{3,30}$/;

const money = (n) => {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : NaN;
};
const toMinor = (n) => Math.round(Number(n) * 100);
const fromMinor = (n) => n / 100;

function positiveMoney(v, what) {
  const n = money(v);
  if (!Number.isFinite(n) || n <= 0) throw new ValidationError(`${what} must be more than 0`);
  if (Math.abs(Number(v) * 100 - toMinor(v)) > 1e-6) {
    throw new ValidationError(`${what} can have at most 2 decimals`);
  }
  return n;
}

/**
 * Shop / platform split of a money amount.
 * shop → all on the shop; platform → all on the platform; both → the two parts the admin
 * typed, each > 0, adding up to the amount to the penny.
 */
function splitFor({ amount, payer, shopShare, platformShare, hasShop = true }) {
  const total = money(amount);
  if (!PAYERS.includes(payer)) throw new ValidationError('Choose who pays: Shop, Admin/platform or Both');
  if (payer !== 'platform' && !hasShop) throw new ValidationError('This ticket has no shop, so only the platform can pay');
  if (payer === 'shop') return { shopShare: total, platformShare: 0 };
  if (payer === 'platform') return { shopShare: 0, platformShare: total };
  const s = money(shopShare);
  const p = money(platformShare);
  if (!Number.isFinite(s) || !Number.isFinite(p)) throw new ValidationError('Enter how much the shop pays and how much the platform pays');
  if (s <= 0 || p <= 0) throw new ValidationError('With Both, the shop and the platform must each pay more than 0');
  if (toMinor(s) + toMinor(p) !== toMinor(total)) {
    throw new ValidationError(`The shop's and the platform's parts must add up to ${total.toFixed(2)} (they add up to ${fromMinor(toMinor(s) + toMinor(p)).toFixed(2)})`);
  }
  return { shopShare: s, platformShare: p };
}

/** Coupon cost split: the shop's percentage of every discount the code gives. */
function couponSharePercent({ payer, shopSharePercent, hasShop = true }) {
  if (!PAYERS.includes(payer)) throw new ValidationError('Choose who pays: Shop, Admin/platform or Both');
  if (payer !== 'platform' && !hasShop) throw new ValidationError('This ticket has no shop, so only the platform can pay');
  if (payer === 'shop') return 100;
  if (payer === 'platform') return 0;
  const pct = Number(shopSharePercent);
  if (!Number.isFinite(pct) || pct <= 0 || pct >= 100) {
    throw new ValidationError("With Both, enter the shop's part of each discount as a percentage between 1 and 99");
  }
  return Math.round(pct * 100) / 100;
}

/** The shop's part of one order's coupon discount, in money. */
function couponShopShareOf(discount, pct) {
  const d = money(discount);
  const p = Number(pct) || 0;
  if (!(d > 0) || !(p > 0)) return 0;
  return fromMinor(Math.round((toMinor(d) * Math.min(100, p)) / 100));
}

/**
 * Coupon settings → the promotion / coupon-code fields.
 * discountType percent: value 1–100, maxDiscount optional cap per order.
 * discountType amount:  value > 0 (money off each order), no cap.
 * maxUses: how many times the code can be used in total (≥ 1).
 * maxOrders: how many of this customer's orders it applies to (≥ 1, ≤ maxUses).
 * minOrder: optional minimum order subtotal. expiresOn: optional YYYY-MM-DD, today or later.
 */
function validateCoupon(c = {}, { today = null } = {}) {
  const code = String(c.code || '').trim().toUpperCase();
  if (!COUPON_CODE_RE.test(code)) throw new ValidationError('The coupon code must be 3–30 letters, numbers, - or _');
  const discountType = c.discountType === 'percent' ? 'percent' : c.discountType === 'amount' ? 'amount' : null;
  if (!discountType) throw new ValidationError('Choose % off or money off');
  const value = money(c.value);
  if (!Number.isFinite(value) || value <= 0) throw new ValidationError('Enter how much the coupon takes off');
  if (discountType === 'percent' && value > 100) throw new ValidationError('A percentage cannot be more than 100');
  let maxDiscount = null;
  if (c.maxDiscount != null && c.maxDiscount !== '') {
    if (discountType !== 'percent') throw new ValidationError('A maximum discount only applies to a % coupon');
    maxDiscount = money(c.maxDiscount);
    if (!Number.isFinite(maxDiscount) || maxDiscount <= 0) throw new ValidationError('The maximum discount per order must be more than 0');
  }
  const wholeAtLeast1 = (v, what) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1 || n > 1000) throw new ValidationError(`${what} must be a whole number from 1 to 1000`);
    return n;
  };
  const maxUses = wholeAtLeast1(c.maxUses ?? 1, 'How many times it can be used');
  const maxOrders = wholeAtLeast1(c.maxOrders ?? maxUses, 'How many orders it applies to');
  if (maxOrders > maxUses) throw new ValidationError('It cannot apply to more orders than the number of times it can be used');
  let minOrder = null;
  if (c.minOrder != null && c.minOrder !== '') {
    minOrder = money(c.minOrder);
    if (!Number.isFinite(minOrder) || minOrder < 0) throw new ValidationError('The minimum order must be 0 or more');
    if (minOrder === 0) minOrder = null;
  }
  let expiresOn = null;
  if (c.expiresOn != null && c.expiresOn !== '') {
    expiresOn = String(c.expiresOn).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(expiresOn) || Number.isNaN(Date.parse(`${expiresOn}T00:00:00Z`))) {
      throw new ValidationError('The expiry date is not a valid date');
    }
    if (today && expiresOn < today) throw new ValidationError('The expiry date is in the past');
  }
  return { code, discountType, value, maxDiscount, maxUses, maxOrders, minOrder, expiresOn };
}

/** Suggested code: SORRY- + 6 characters without look-alikes (0/O, 1/I/L). */
function suggestCouponCode(random = Math.random) {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 6; i += 1) s += alphabet[Math.floor(random() * alphabet.length) % alphabet.length];
  return `SORRY-${s}`;
}

/**
 * Validate a "Give compensation" request against the ticket.
 * ctx: { hasCustomer, hasShop, hasOrder, today }
 * Returns the normalized request.
 */
function validateRequest(body = {}, ctx = {}) {
  const recipient = body.recipient === 'shop' ? 'shop' : body.recipient === 'customer' ? 'customer' : null;
  if (!recipient) throw new ValidationError('Choose who gets it: the customer or the shop');
  const kind = String(body.kind || '');
  if (!KINDS.includes(kind)) throw new ValidationError('Choose what to give');
  if (recipient === 'customer' && !CUSTOMER_KINDS.includes(kind)) throw new ValidationError('That cannot be given to a customer');
  if (recipient === 'shop' && !SHOP_KINDS.includes(kind)) throw new ValidationError('That cannot be given to a shop');
  if (recipient === 'customer' && !ctx.hasCustomer) throw new ValidationError('This ticket has no customer');
  if (recipient === 'shop' && !ctx.hasShop) throw new ValidationError('This ticket has no shop');
  if (REFUND_KINDS.includes(kind) && !ctx.hasOrder) throw new ValidationError('A refund needs an order on the ticket');
  const note = String(body.note ?? '').replace(/\r\n/g, '\n').trim().slice(0, MAX_NOTE);
  if (note.length < 3) throw new ValidationError('Write a short note: why this is given (staff only)');
  const out = { recipient, kind, note, payer: recipient === 'shop' ? 'platform' : body.payer };
  if (recipient === 'shop' && body.payer && body.payer !== 'platform') {
    throw new ValidationError("Compensation to a shop is paid by the platform");
  }
  if (kind === KIND.COUPON) {
    out.coupon = validateCoupon(body.coupon || {}, { today: ctx.today || null });
    out.shopSharePercent = couponSharePercent({ payer: out.payer, shopSharePercent: body.shopSharePercent, hasShop: ctx.hasShop });
    out.amount = out.coupon.discountType === 'amount' ? out.coupon.value : null;
    return out;
  }
  out.amount = positiveMoney(body.amount, 'The amount');
  const split = splitFor({ amount: out.amount, payer: out.payer, shopShare: body.shopShare, platformShare: body.platformShare, hasShop: ctx.hasShop });
  out.shopShare = split.shopShare;
  out.platformShare = split.platformShare;
  return out;
}

/**
 * Money flow of one compensation.
 *   amount            what the recipient gets
 *   shopShare         what the admin chose the shop pays
 *   refundShopCost    for refunds: what the refund service itself takes from the shop (K)
 * Returns { customerGets, shopGets, shopCost, platformCost, balancing } where balancing is the
 * extra settlement adjustment on the shop's wallet: { type: 'debit'|'credit', amount } or null.
 */
function moneyFlow({ kind, amount, shopShare = 0, refundShopCost = 0 }) {
  const a = money(amount) || 0;
  const s = money(shopShare) || 0;
  if (kind === KIND.SHOP_CREDIT) {
    return { customerGets: 0, shopGets: a, shopCost: 0, platformCost: a, balancing: null, shopWalletChange: a };
  }
  if (kind === KIND.COUPON) {
    return { customerGets: 0, shopGets: 0, shopCost: 0, platformCost: 0, balancing: null, shopWalletChange: 0, perUse: true };
  }
  if (REFUND_KINDS.includes(kind)) {
    const k = money(refundShopCost) || 0;
    const diffMinor = toMinor(s) - toMinor(k);
    const balancing = diffMinor === 0 ? null : { type: diffMinor > 0 ? 'debit' : 'credit', amount: fromMinor(Math.abs(diffMinor)) };
    return {
      customerGets: a,
      shopGets: 0,
      shopCost: s,
      platformCost: fromMinor(toMinor(a) - toMinor(s)),
      refundServiceShopCost: k,
      balancing,
      shopWalletChange: -s,
    };
  }
  // credit
  return {
    customerGets: a,
    shopGets: 0,
    shopCost: s,
    platformCost: fromMinor(toMinor(a) - toMinor(s)),
    balancing: s > 0 ? { type: 'debit', amount: s } : null,
    shopWalletChange: -s,
  };
}

/** Totals for the ticket (resolve dialog): customer got, shop got, shop cost, platform cost. */
function totalsOf(rows = []) {
  const t = { customerGets: 0, shopGets: 0, shopCost: 0, platformCost: 0, coupons: 0, couponShopCostSoFar: 0, couponDiscountSoFar: 0, currency: null, count: 0 };
  const add = (k, v) => {
    t[k] = fromMinor(toMinor(t[k]) + toMinor(Number(v) || 0));
  };
  for (const r of rows) {
    if (r.status === 'failed') continue;
    t.count += 1;
    t.currency = t.currency || r.currency || null;
    if (r.kind === KIND.COUPON) {
      t.coupons += 1;
      add('couponShopCostSoFar', r.couponShopCostSoFar);
      add('couponDiscountSoFar', r.couponDiscountSoFar);
      add('customerGets', r.couponDiscountSoFar);
      add('shopCost', r.couponShopCostSoFar);
      add('platformCost', (Number(r.couponDiscountSoFar) || 0) - (Number(r.couponShopCostSoFar) || 0));
      continue;
    }
    if (r.recipientType === 'shop') add('shopGets', r.amount);
    else add('customerGets', r.amount);
    add('shopCost', r.shopShare);
    add('platformCost', r.platformShare);
  }
  return t;
}

/** Message to the recipient (chat, push, email), e.g. "We've added £8.00 credit to your account." */
function recipientMessage({ kind, amount, symbol = '£', coupon = null, orderNumber = null }) {
  const m = (v) => `${symbol}${Number(v).toFixed(2).replace(/\.00$/, '')}`;
  switch (kind) {
    case KIND.CREDIT:
      return `We've added ${m(amount)} credit to your account. It comes off your next order automatically.`;
    case KIND.REFUND_CARD:
      return `We've refunded ${m(amount)}${orderNumber ? ` for order ${orderNumber}` : ''} to your card. It usually shows in 5–10 working days.`;
    case KIND.REFUND_CASH:
      return `We've arranged a cash refund of ${m(amount)}${orderNumber ? ` for order ${orderNumber}` : ''}. The shop will hand it back to you.`;
    case KIND.COUPON: {
      const off = coupon.discountType === 'percent' ? `${coupon.value}% off` : `${m(coupon.value)} off`;
      const cap = coupon.discountType === 'percent' && coupon.maxDiscount ? ` (up to ${m(coupon.maxDiscount)})` : '';
      const orders = coupon.maxOrders > 1 ? ` your next ${coupon.maxOrders} orders` : ' your next order';
      const min = coupon.minOrder ? ` on orders over ${m(coupon.minOrder)}` : '';
      const until = coupon.expiresOn ? `. Use it by ${coupon.expiresOn}` : '';
      return `Here's a coupon for ${off}${cap}${orders}${min}: ${coupon.code}. Enter it at checkout${until}.`;
    }
    case KIND.SHOP_CREDIT:
      return `We've added ${m(amount)} to your earnings with Just Dry Cleans.`;
    default:
      return '';
  }
}

module.exports = {
  KIND,
  KINDS,
  CUSTOMER_KINDS,
  SHOP_KINDS,
  REFUND_KINDS,
  PAYERS,
  KIND_LABELS,
  money,
  splitFor,
  couponSharePercent,
  couponShopShareOf,
  validateCoupon,
  suggestCouponCode,
  validateRequest,
  moneyFlow,
  totalsOf,
  recipientMessage,
};
