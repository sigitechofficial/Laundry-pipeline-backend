'use strict';

/**
 * Support ticket compensation rules (pure, no database): who-pays split, request validation,
 * money flow per kind (incl. the refund balancing adjustment), coupon settings, totals,
 * messages, and the coupon shop share per redemption.
 */

const assert = require('assert');
const rules = require('../services/support/supportCompensationRules');

const throwsMsg = (fn, re) => assert.throws(fn, (e) => e.name === 'ValidationError' && re.test(e.message), String(re));

// ─── who pays ───────────────────────────────────────────────────────────────
assert.deepStrictEqual(rules.splitFor({ amount: 8, payer: 'shop' }), { shopShare: 8, platformShare: 0 });
assert.deepStrictEqual(rules.splitFor({ amount: 8, payer: 'platform' }), { shopShare: 0, platformShare: 8 });
assert.deepStrictEqual(rules.splitFor({ amount: 10, payer: 'both', shopShare: 6.5, platformShare: '3.50' }), { shopShare: 6.5, platformShare: 3.5 });
// pennies add up exactly (0.1 + 0.2 style float errors are not a mismatch)
assert.deepStrictEqual(rules.splitFor({ amount: 0.3, payer: 'both', shopShare: 0.1, platformShare: 0.2 }), { shopShare: 0.1, platformShare: 0.2 });
throwsMsg(() => rules.splitFor({ amount: 10, payer: 'both', shopShare: 6, platformShare: 3 }), /add up to 10\.00 \(they add up to 9\.00\)/);
throwsMsg(() => rules.splitFor({ amount: 10, payer: 'both', shopShare: 10, platformShare: 0 }), /each pay more than 0/);
throwsMsg(() => rules.splitFor({ amount: 10, payer: 'both', shopShare: -1, platformShare: 11 }), /each pay more than 0/);
throwsMsg(() => rules.splitFor({ amount: 10, payer: 'both' }), /Enter how much/);
throwsMsg(() => rules.splitFor({ amount: 10, payer: 'nobody' }), /Choose who pays/);
throwsMsg(() => rules.splitFor({ amount: 10, payer: 'shop', hasShop: false }), /no shop/);
assert.deepStrictEqual(rules.splitFor({ amount: 10, payer: 'platform', hasShop: false }), { shopShare: 0, platformShare: 10 });

// Coupon split: the shop's % of each discount
assert.strictEqual(rules.couponSharePercent({ payer: 'shop' }), 100);
assert.strictEqual(rules.couponSharePercent({ payer: 'platform' }), 0);
assert.strictEqual(rules.couponSharePercent({ payer: 'both', shopSharePercent: '40' }), 40);
throwsMsg(() => rules.couponSharePercent({ payer: 'both', shopSharePercent: 100 }), /between 1 and 99/);
throwsMsg(() => rules.couponSharePercent({ payer: 'both' }), /between 1 and 99/);
assert.strictEqual(rules.couponShopShareOf(5, 40), 2);
assert.strictEqual(rules.couponShopShareOf(3.33, 50), 1.67); // rounded to the penny
assert.strictEqual(rules.couponShopShareOf(5, 0), 0);
assert.strictEqual(rules.couponShopShareOf(0, 100), 0);

// ─── request validation ─────────────────────────────────────────────────────
const ctx = { hasCustomer: true, hasShop: true, hasOrder: true, today: '2026-12-08' };
let r = rules.validateRequest({ recipient: 'customer', kind: 'credit', amount: '8', payer: 'shop', note: 'Shirt shrank' }, ctx);
assert.deepStrictEqual([r.kind, r.amount, r.shopShare, r.platformShare], ['credit', 8, 8, 0]);
throwsMsg(() => rules.validateRequest({ recipient: 'customer', kind: 'credit', amount: 8, payer: 'shop', note: '' }, ctx), /short note/);
throwsMsg(() => rules.validateRequest({ recipient: 'customer', kind: 'credit', amount: 0, payer: 'shop', note: 'abc' }, ctx), /more than 0/);
throwsMsg(() => rules.validateRequest({ recipient: 'customer', kind: 'credit', amount: 8.005, payer: 'shop', note: 'abc' }, ctx), /2 decimals/);
throwsMsg(() => rules.validateRequest({ recipient: 'customer', kind: 'shop_credit', amount: 8, payer: 'shop', note: 'abc' }, ctx), /cannot be given to a customer/);
throwsMsg(() => rules.validateRequest({ recipient: 'shop', kind: 'credit', amount: 8, note: 'abc' }, ctx), /cannot be given to a shop/);
throwsMsg(() => rules.validateRequest({ recipient: 'shop', kind: 'shop_credit', amount: 8, payer: 'shop', note: 'abc' }, ctx), /paid by the platform/);
r = rules.validateRequest({ recipient: 'shop', kind: 'shop_credit', amount: 12, note: 'Bad customer' }, ctx);
assert.deepStrictEqual([r.payer, r.shopShare, r.platformShare], ['platform', 0, 12]);
throwsMsg(() => rules.validateRequest({ recipient: 'customer', kind: 'refund_cash', amount: 5, payer: 'shop', note: 'abc' }, { ...ctx, hasOrder: false }), /needs an order/);
throwsMsg(() => rules.validateRequest({ recipient: 'customer', kind: 'credit', amount: 5, payer: 'shop', note: 'abc' }, { ...ctx, hasCustomer: false }), /no customer/);
throwsMsg(() => rules.validateRequest({ recipient: 'shop', kind: 'shop_credit', amount: 5, note: 'abc' }, { ...ctx, hasShop: false }), /no shop/);
throwsMsg(() => rules.validateRequest({ recipient: 'x', kind: 'credit' }, ctx), /who gets it/);
throwsMsg(() => rules.validateRequest({ recipient: 'customer', kind: 'gift' }, ctx), /what to give/);

// ─── coupon settings ────────────────────────────────────────────────────────
let c = rules.validateCoupon({ code: ' sorry-ab12 ', discountType: 'percent', value: 20, maxDiscount: 10, maxUses: 2, maxOrders: 2, minOrder: 15, expiresOn: '2027-01-31' }, { today: '2026-12-08' });
assert.deepStrictEqual(c, { code: 'SORRY-AB12', discountType: 'percent', value: 20, maxDiscount: 10, maxUses: 2, maxOrders: 2, minOrder: 15, expiresOn: '2027-01-31' });
c = rules.validateCoupon({ code: 'SORRY5', discountType: 'amount', value: 5 });
assert.deepStrictEqual([c.maxUses, c.maxOrders, c.minOrder, c.expiresOn, c.maxDiscount], [1, 1, null, null, null]);
throwsMsg(() => rules.validateCoupon({ code: 'ab', discountType: 'amount', value: 5 }), /3–30 letters/);
throwsMsg(() => rules.validateCoupon({ code: 'BAD CODE', discountType: 'amount', value: 5 }), /3–30 letters/);
throwsMsg(() => rules.validateCoupon({ code: 'OK123', discountType: 'free', value: 5 }), /% off or money off/);
throwsMsg(() => rules.validateCoupon({ code: 'OK123', discountType: 'percent', value: 120 }), /more than 100/);
throwsMsg(() => rules.validateCoupon({ code: 'OK123', discountType: 'percent', value: 0 }), /takes off/);
throwsMsg(() => rules.validateCoupon({ code: 'OK123', discountType: 'amount', value: 5, maxDiscount: 3 }), /only applies to a %/);
throwsMsg(() => rules.validateCoupon({ code: 'OK123', discountType: 'amount', value: 5, maxUses: 0 }), /1 to 1000/);
throwsMsg(() => rules.validateCoupon({ code: 'OK123', discountType: 'amount', value: 5, maxUses: 1.5 }), /whole number/);
throwsMsg(() => rules.validateCoupon({ code: 'OK123', discountType: 'amount', value: 5, maxUses: 1, maxOrders: 2 }), /more orders than/);
throwsMsg(() => rules.validateCoupon({ code: 'OK123', discountType: 'amount', value: 5, expiresOn: '2026-12-01' }, { today: '2026-12-08' }), /in the past/);
throwsMsg(() => rules.validateCoupon({ code: 'OK123', discountType: 'amount', value: 5, expiresOn: '2026-13-45' }), /not a valid date/);
assert.strictEqual(rules.validateCoupon({ code: 'OK123', discountType: 'amount', value: 5, minOrder: 0 }).minOrder, null);
r = rules.validateRequest({ recipient: 'customer', kind: 'coupon', payer: 'both', shopSharePercent: 50, note: 'abc', coupon: { code: 'SORRY-X1', discountType: 'percent', value: 10 } }, ctx);
assert.deepStrictEqual([r.amount, r.shopSharePercent, r.coupon.code], [null, 50, 'SORRY-X1']);
r = rules.validateRequest({ recipient: 'customer', kind: 'coupon', payer: 'platform', note: 'abc', coupon: { code: 'SORRY-X2', discountType: 'amount', value: 5 } }, ctx);
assert.deepStrictEqual([r.amount, r.shopSharePercent], [5, 0]);
// Suggested codes: SORRY- + 6 unambiguous characters, valid for the engine
for (let i = 0; i < 50; i += 1) {
  const code = rules.suggestCouponCode();
  assert.match(code, /^SORRY-[A-HJ-KM-NP-Z2-9]{6}$/);
  assert.strictEqual(rules.validateCoupon({ code, discountType: 'amount', value: 1 }).code, code);
}
assert.strictEqual(rules.suggestCouponCode(() => 0), 'SORRY-AAAAAA');
assert.strictEqual(rules.suggestCouponCode(() => 0.9999999), 'SORRY-999999');

// ─── money flow ─────────────────────────────────────────────────────────────
// Credit £8, shop pays all: shop wallet −8 (one debit), platform cost 0
assert.deepStrictEqual(rules.moneyFlow({ kind: 'credit', amount: 8, shopShare: 8 }), {
  customerGets: 8, shopGets: 0, shopCost: 8, platformCost: 0, balancing: { type: 'debit', amount: 8 }, shopWalletChange: -8,
});
// Credit £8, platform pays: no shop entry
assert.deepStrictEqual(rules.moneyFlow({ kind: 'credit', amount: 8, shopShare: 0 }).balancing, null);
assert.strictEqual(rules.moneyFlow({ kind: 'credit', amount: 8, shopShare: 0 }).platformCost, 8);
// Refund £20, shop £12 / platform £8; refund service already claws £9 commission → extra £3 debit
let f = rules.moneyFlow({ kind: 'refund_cash', amount: 20, shopShare: 12, refundShopCost: 9 });
assert.deepStrictEqual([f.customerGets, f.shopCost, f.platformCost, f.balancing], [20, 12, 8, { type: 'debit', amount: 3 }]);
// Refund £20, platform pays all; service claws £9 → £9 credited back to the shop
f = rules.moneyFlow({ kind: 'refund_card', amount: 20, shopShare: 0, refundShopCost: 9 });
assert.deepStrictEqual([f.shopCost, f.platformCost, f.balancing], [0, 20, { type: 'credit', amount: 9 }]);
// Refund where the service already took exactly the shop's share: no extra adjustment
f = rules.moneyFlow({ kind: 'refund_card', amount: 20, shopShare: 16, refundShopCost: 16 });
assert.strictEqual(f.balancing, null);
// Float-safe: 0.1 + 0.2
f = rules.moneyFlow({ kind: 'refund_cash', amount: 0.3, shopShare: 0.3, refundShopCost: 0.1 });
assert.deepStrictEqual(f.balancing, { type: 'debit', amount: 0.2 });
// Shop credit: wallet +A, platform pays
assert.deepStrictEqual(rules.moneyFlow({ kind: 'shop_credit', amount: 15 }), {
  customerGets: 0, shopGets: 15, shopCost: 0, platformCost: 15, balancing: null, shopWalletChange: 15,
});
// Coupon: nothing moves now
assert.strictEqual(rules.moneyFlow({ kind: 'coupon' }).perUse, true);
assert.strictEqual(rules.moneyFlow({ kind: 'coupon' }).shopWalletChange, 0);
// Invariant: for every split, the shop's net change equals −shopShare (debit after the service's clawback)
for (const [amount, shopShare, k] of [[20, 12, 9], [20, 0, 9], [20, 20, 0], [5.55, 2.22, 3.33], [100, 50, 50]]) {
  const fl = rules.moneyFlow({ kind: 'refund_card', amount, shopShare, refundShopCost: k });
  const bal = fl.balancing ? (fl.balancing.type === 'debit' ? -fl.balancing.amount : fl.balancing.amount) : 0;
  assert.strictEqual(Math.round((-k + bal) * 100) + 0, Math.round(-shopShare * 100) + 0, `${amount}/${shopShare}/${k}`);
  assert.strictEqual(Math.round((fl.shopCost + fl.platformCost) * 100), Math.round(amount * 100));
}

// ─── totals for the resolve dialog ──────────────────────────────────────────
const t = rules.totalsOf([
  { kind: 'credit', recipientType: 'customer', amount: 8, shopShare: 8, platformShare: 0, currency: 'GBP', status: 'done' },
  { kind: 'refund_cash', recipientType: 'customer', amount: 20, shopShare: 12, platformShare: 8, status: 'done' },
  { kind: 'shop_credit', recipientType: 'shop', amount: 5, shopShare: 0, platformShare: 5, status: 'done' },
  { kind: 'coupon', recipientType: 'customer', amount: null, couponDiscountSoFar: 4, couponShopCostSoFar: 2, status: 'done' },
  { kind: 'credit', recipientType: 'customer', amount: 99, shopShare: 0, platformShare: 99, status: 'failed' },
]);
assert.deepStrictEqual(
  { c: t.customerGets, sg: t.shopGets, sc: t.shopCost, pc: t.platformCost, coupons: t.coupons, n: t.count, cur: t.currency },
  { c: 32, sg: 5, sc: 22, pc: 15, coupons: 1, n: 4, cur: 'GBP' }
);

// ─── messages ───────────────────────────────────────────────────────────────
assert.strictEqual(rules.recipientMessage({ kind: 'credit', amount: 8, symbol: '£' }), "We've added £8 credit to your account. It comes off your next order automatically.");
assert.match(rules.recipientMessage({ kind: 'refund_cash', amount: 12.5, symbol: '£', orderNumber: '446-1' }), /cash refund of £12\.50 for order 446-1/);
assert.match(
  rules.recipientMessage({ kind: 'coupon', symbol: '£', coupon: { code: 'SORRY-X', discountType: 'percent', value: 20, maxDiscount: 10, maxOrders: 2, minOrder: 15, expiresOn: '2027-01-31' } }),
  /20% off \(up to £10\) your next 2 orders on orders over £15: SORRY-X\. Enter it at checkout\. Use it by 2027-01-31/
);
assert.match(rules.recipientMessage({ kind: 'shop_credit', amount: 5, symbol: '£' }), /added £5 to your earnings/);

// ─── coupon shop share wallet description (idempotency key per redemption) ─
require('./stubSequelizeModels').install();
const share = require('../services/support/supportCouponShare');
const d1 = share.describe({ shopSharePercent: '40.00', couponCode: 'SORRY-X' }, 'JDC-T-10005', { id: 7 }, false);
assert.strictEqual(d1, 'Support ticket JDC-T-10005: coupon SORRY-X shop share 40% [redemption 7]');
assert.strictEqual(share.describe({ shopSharePercent: 40, couponCode: 'SORRY-X' }, 'JDC-T-10005', { id: 7 }, true), `${d1} reversed`);

console.log('supportCompensation.test.js passed');
