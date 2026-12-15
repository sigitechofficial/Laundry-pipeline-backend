'use strict';
/**
 * Item, category and service offers: how a % or £ amount lands on the invoice lines.
 *   - £ amount 'once' (shared by the matching pieces) vs 'each' (every piece)
 *   - add-ons on the discounted garments included or not
 *   - items counted only in chosen services
 *   - caps, minimum spend, whole-order offers, stacking
 * Pure (models stubbed), so it runs in CI.
 */
const assert = require('assert');

require('./stubSequelizeModels').install();
require('../utils/currencySymbols').primeCurrencySymbols([{ name: 'GBP', symbol: '£' }]);

const {
  computeBenefit, applyBenefit, createPricingState, limitBasket, lineMatchesTarget, includesAddOns, amountAppliesOf,
} = require('../services/promotions/benefitHandlers');
const { buildOfferLabel } = require('../services/promotions/promotionEngine');
const { normalizePayload, validatePromotion } = require('../services/Admin/promotionAdminService');

// Catalog: Laundry (service 1) and Dry Clean (service 2).
const LAUNDRY = 1;
const DRY_CLEAN = 2;
const SHIRTS_CAT = 10; // Dry Clean → Shirts
const SUITS_CAT = 11; // Dry Clean → Suits
const SHIRT = 21;
const SUIT = 22;
const TOWEL = 31; // Laundry item
const STAIN = 501; // add-on
const HANGER = 502; // add-on

const garment = (serviceId, categoryId, subCategoryId, price, qty) => ({
  serviceId, categoryId, subCategoryId, addonId: null, parentSubCategoryId: null, price, qty,
});
// An add-on row as the invoice builds it: the garment's service and category, its item as parent.
const addOn = (serviceId, categoryId, parentSubCategoryId, addonId, price, qty) => ({
  serviceId, categoryId, subCategoryId: null, addonId, parentSubCategoryId, price, qty,
});
const contextOf = (lineItems) => ({
  basket: {
    lineItems,
    subtotal: lineItems.reduce((s, li) => s + li.price * li.qty, 0),
    itemCount: lineItems.reduce((s, li) => s + li.qty, 0),
  },
});

const run = (promo, lineItems, state = createPricingState(contextOf(lineItems))) => {
  const benefit = computeBenefit({ id: 1, currency: 'GBP', ...promo }, state);
  benefit.lineMinor.forEach((v, i) => {
    assert.ok(v >= 0 && v <= state.lines[i].balanceMinor, 'a line never goes below £0');
  });
  assert.strictEqual(benefit.lineMinor.reduce((s, v) => s + v, 0), benefit.totalSavingMinor, 'line discounts add up');
  return benefit;
};

// A Dry Clean order: 1 suit £15 with stain removal £3, 3 shirts £4 (£12), 2 towels (Laundry) £2.50.
const ORDER = [
  garment(DRY_CLEAN, SUITS_CAT, SUIT, 15, 1),
  addOn(DRY_CLEAN, SUITS_CAT, SUIT, STAIN, 3, 1),
  garment(DRY_CLEAN, SHIRTS_CAT, SHIRT, 4, 3),
  garment(LAUNDRY, 40, TOWEL, 2.5, 2),
];

const service = (extra = {}) => ({ benefitType: 'service_discount', targetType: 'service', targetIds: [DRY_CLEAN], ...extra });

// ─── £ amount once vs each ─────────────────────────────────────────────────

// The reported case: £20 on Dry Clean. Older offers (no choice saved) = £20 on every piece.
{
  const b = run(service({ discountMode: 'amount', discountValue: 20 }), ORDER);
  // suit £15 (capped at its price) + 3 shirts £12 (each capped at £4) = £27; add-on and towels untouched.
  assert.deepStrictEqual(b.lineMinor, [1500, 0, 1200, 0]);
  assert.strictEqual(b.label, '£20.00 OFF each');
  assert.strictEqual(amountAppliesOf(service()), 'each');
}

// £20 once: £20 in total, shared by the Dry Clean garments (£15 + £12 = £27) in proportion.
{
  const b = run(service({ discountMode: 'amount', discountValue: 20, benefitConfig: { amountApplies: 'once' } }), ORDER);
  assert.strictEqual(b.totalSavingMinor, 2000);
  assert.deepStrictEqual(b.lineMinor, [1111, 0, 889, 0]);
  assert.strictEqual(b.label, '£20.00 OFF');
}

// £20 once on a smaller order: never more than those items cost (2 shirts = £8).
{
  const b = run(service({ discountMode: 'amount', discountValue: 20, benefitConfig: { amountApplies: 'once' } }), [
    garment(DRY_CLEAN, SHIRTS_CAT, SHIRT, 4, 2), garment(LAUNDRY, 40, TOWEL, 2.5, 2),
  ]);
  assert.deepStrictEqual(b.lineMinor, [800, 0]);
}

// £20 once and no Dry Clean in the order: nothing.
assert.strictEqual(run(service({ discountMode: 'amount', discountValue: 20, benefitConfig: { amountApplies: 'once' } }), [
  garment(LAUNDRY, 40, TOWEL, 2.5, 2),
]).totalSavingMinor, 0);

// £2 off each piece: 1 suit + 3 shirts = 4 pieces = £8; with "Up to £5" = £5 in total.
{
  assert.strictEqual(run(service({ discountMode: 'amount', discountValue: 2, benefitConfig: { amountApplies: 'each' } }), ORDER).totalSavingMinor, 800);
  const capped = run(service({ discountMode: 'amount', discountValue: 2, maxDiscountCap: 5, benefitConfig: { amountApplies: 'each' } }), ORDER);
  assert.strictEqual(capped.totalSavingMinor, 500);
}

// ─── % off ─────────────────────────────────────────────────────────────────

// 10% off Dry Clean, add-ons not included: 10% of £15 + £12 = £2.70.
assert.strictEqual(run(service({ discountMode: 'percent', discountValue: 10 }), ORDER).totalSavingMinor, 270);
// Add-ons included: the stain removal on the suit too (10% of £30) = £3.00.
{
  const b = run(service({ discountMode: 'percent', discountValue: 10, benefitConfig: { addOns: 'include' } }), ORDER);
  assert.deepStrictEqual(b.lineMinor, [150, 30, 120, 0]);
}
// 10% up to £2: £2.
assert.strictEqual(run(service({ discountMode: 'percent', discountValue: 10, maxDiscountCap: 2 }), ORDER).totalSavingMinor, 200);
// 100% never takes a line below £0.
assert.strictEqual(run(service({ discountMode: 'percent', discountValue: 100 }), ORDER).totalSavingMinor, 2700);

// £20 once with add-ons included: shared by suit £15, its add-on £3 and shirts £12 (£30).
{
  const b = run(service({ discountMode: 'amount', discountValue: 20, benefitConfig: { amountApplies: 'once', addOns: 'include' } }), ORDER);
  assert.strictEqual(b.totalSavingMinor, 2000);
  assert.deepStrictEqual(b.lineMinor, [1000, 200, 800, 0]);
}

// ─── Specific items ────────────────────────────────────────────────────────

const shirtOffer = (extra = {}) => ({ benefitType: 'item_discount', targetType: 'subCategory', targetIds: [SHIRT], discountMode: 'percent', discountValue: 50, ...extra });
const SHIRT_ORDER = [
  garment(DRY_CLEAN, SHIRTS_CAT, SHIRT, 4, 2),
  addOn(DRY_CLEAN, SHIRTS_CAT, SHIRT, HANGER, 1, 2),
  garment(DRY_CLEAN, SUITS_CAT, SUIT, 15, 1),
  addOn(DRY_CLEAN, SUITS_CAT, SUIT, STAIN, 3, 1),
];
// 50% off shirts: £4 of the shirts. The hanger add-on on the shirts only when included;
// the suit's add-on never (its garment is not a shirt).
assert.deepStrictEqual(run(shirtOffer(), SHIRT_ORDER).lineMinor, [400, 0, 0, 0]);
assert.deepStrictEqual(run(shirtOffer({ benefitConfig: { addOns: 'include' } }), SHIRT_ORDER).lineMinor, [400, 100, 0, 0]);
// Items counted only in chosen services: shirts in Laundry only → the Dry Clean shirts get nothing.
assert.strictEqual(run(shirtOffer({ benefitConfig: { onlyServiceIds: [LAUNDRY] } }), SHIRT_ORDER).totalSavingMinor, 0);
assert.strictEqual(run(shirtOffer({ benefitConfig: { onlyServiceIds: [DRY_CLEAN] } }), SHIRT_ORDER).totalSavingMinor, 400);
// £3 once on shirts with add-ons: shared by shirts £8 and their hangers £2.
assert.deepStrictEqual(
  run(shirtOffer({ discountMode: 'amount', discountValue: 3, benefitConfig: { amountApplies: 'once', addOns: 'include' } }), SHIRT_ORDER).lineMinor,
  [240, 60, 0, 0],
);

// Category offer with add-ons: the suit and its stain removal.
assert.deepStrictEqual(
  run({ benefitType: 'category_discount', targetType: 'category', targetIds: [SUITS_CAT], discountMode: 'percent', discountValue: 20, benefitConfig: { addOns: 'include' } }, SHIRT_ORDER).lineMinor,
  [0, 0, 300, 60],
);

// "All items" offers always covered add-ons (unchanged); 'exclude' leaves them out.
{
  const all = { benefitType: 'item_discount', targetType: 'all', discountMode: 'percent', discountValue: 10 };
  assert.ok(includesAddOns(all));
  assert.strictEqual(run(all, SHIRT_ORDER).totalSavingMinor, 80 + 20 + 150 + 30);
  assert.strictEqual(run({ ...all, benefitConfig: { addOns: 'exclude' } }, SHIRT_ORDER).totalSavingMinor, 80 + 150);
}
// Offers for chosen add-ons are about the add-ons themselves.
assert.deepStrictEqual(
  run({ benefitType: 'item_discount', targetType: 'addon', targetIds: [STAIN], discountMode: 'percent', discountValue: 50 }, SHIRT_ORDER).lineMinor,
  [0, 0, 0, 150],
);
// An add-on priced at booking (no garment known yet) never matches an "add-ons included" offer.
assert.strictEqual(lineMatchesTarget(service({ benefitConfig: { addOns: 'include' } }), {
  serviceId: null, categoryId: null, subCategoryId: null, addonId: STAIN, parentSubCategoryId: null,
}), false);

// ─── Minimum spend counts the offer's own items ───────────────────────────

{
  const ctx = contextOf(ORDER);
  assert.strictEqual(limitBasket(service(), ctx).subtotal, 27, 'suit + shirts');
  assert.strictEqual(limitBasket(service({ benefitConfig: { addOns: 'include' } }), ctx).subtotal, 30, 'plus the add-on');
  assert.strictEqual(limitBasket(service(), ctx).itemCount, 4);
}

// ─── Whole-order offers ────────────────────────────────────────────────────

// 10% off the order up to £3: total £35 → £3.50 → capped £3.
assert.strictEqual(run({ benefitType: 'basket_discount', targetType: 'basket', discountMode: 'percent', discountValue: 10, maxDiscountCap: 3 }, ORDER).totalSavingMinor, 300);
// £5 off the order: shared over every line, add-ons included.
{
  const b = run({ benefitType: 'basket_discount', targetType: 'basket', discountMode: 'amount', discountValue: 5 }, ORDER);
  assert.strictEqual(b.totalSavingMinor, 500);
  assert.ok(b.lineMinor[1] > 0, 'the add-on carries part of a whole-order discount');
}
// £50 off a £35 order: £35, never more.
assert.strictEqual(run({ benefitType: 'basket_discount', targetType: 'basket', discountMode: 'amount', discountValue: 50 }, ORDER).totalSavingMinor, 3500);

// ─── Two item offers on the same lines ────────────────────────────────────

{
  const state = createPricingState(contextOf(ORDER));
  const first = { id: 1, currency: 'GBP', ...service({ discountMode: 'percent', discountValue: 10 }) };
  const b1 = computeBenefit(first, state);
  applyBenefit(first, state, b1);
  // Not combinable: a second Dry Clean offer cannot touch the same pieces.
  assert.strictEqual(computeBenefit({ id: 2, currency: 'GBP', ...service({ discountMode: 'percent', discountValue: 10 }) }, state).totalSavingMinor, 0);
  // Combinable second offer works on what is left (90% of each line).
  const firstStackable = createPricingState(contextOf(ORDER));
  const a = { ...first, stackable: true };
  applyBenefit(a, firstStackable, computeBenefit(a, firstStackable));
  const b2 = computeBenefit({ id: 2, currency: 'GBP', stackable: true, ...service({ discountMode: 'percent', discountValue: 10 }) }, firstStackable);
  assert.strictEqual(b2.totalSavingMinor, 135 + 108);
}

// ─── Offer text customers see ─────────────────────────────────────────────

assert.strictEqual(
  buildOfferLabel({ ...service({ discountMode: 'amount', discountValue: 20, benefitConfig: { amountApplies: 'once' } }), currency: 'GBP' }, null, ['Dry Clean']),
  '£20.00 OFF Dry Clean',
);
assert.strictEqual(
  buildOfferLabel({ ...service({ discountMode: 'amount', discountValue: 2 }), currency: 'GBP' }, null, ['Dry Clean']),
  '£2.00 OFF each item in Dry Clean',
);
assert.strictEqual(
  buildOfferLabel({ ...service({ discountMode: 'percent', discountValue: 10, benefitConfig: { addOns: 'include' } }), currency: 'GBP' }, null, ['Dry Clean']),
  '10% OFF Dry Clean (add-ons included)',
);
assert.strictEqual(
  buildOfferLabel({ ...shirtOffer({ discountMode: 'amount', discountValue: 3, benefitConfig: { amountApplies: 'once', addOns: 'include' } }), currency: 'GBP' }, null, ['Shirt']),
  '£3.00 OFF Shirt (add-ons included)',
);

// ─── Admin validation ─────────────────────────────────────────────────────

{
  const base = {
    name: 'Dry Clean £20', zoneScopeMode: 'all', activationType: 'automatic', visibility: 'public',
    repricingPolicy: 'recalculate', priority: 50, perCustomerLimit: null, currency: 'GBP',
    benefitType: 'service_discount', targetType: 'service', targetIds: [DRY_CLEAN], discountMode: 'amount', discountValue: '20',
  };
  const payload = normalizePayload({ ...base, benefitConfig: { amountApplies: 'ONCE', addOns: 'Include', onlyServiceIds: [] } });
  assert.deepStrictEqual(payload.benefitConfig, { amountApplies: 'once', addOns: 'include' });
  assert.doesNotThrow(() => validatePromotion(payload));
  assert.throws(() => validatePromotion({ ...payload, benefitConfig: { amountApplies: 'sometimes' } }), /once.*each/);
  assert.throws(() => validatePromotion({ ...payload, benefitConfig: { addOns: 'maybe' } }), /Add-ons/);
  assert.deepStrictEqual(normalizePayload({ ...base, benefitConfig: { amountApplies: '' } }).benefitConfig, {});
  // One customer can't be allowed more uses than the offer has in total.
  assert.throws(() => validatePromotion({ ...payload, perCustomerLimit: 3, globalUsageLimit: 2 }), /Uses per customer \(3\).*total orders \(2\)/);
  assert.doesNotThrow(() => validatePromotion({ ...payload, perCustomerLimit: 2, globalUsageLimit: 2 }));
  assert.doesNotThrow(() => validatePromotion({ ...payload, perCustomerLimit: 5, globalUsageLimit: null }));
  // A code: uses per customer can't be more than the code's own limit.
  const coded = { ...payload, activationType: 'coupon_required', visibility: 'private_code' };
  assert.throws(() => validatePromotion({ ...coded, couponCodes: [{ code: 'XMAS1', usageLimit: 2, perCustomerLimit: 3 }] }), /XMAS1.*\(3\).*limit \(2\)/);
  assert.doesNotThrow(() => validatePromotion({ ...coded, couponCodes: [{ code: 'XMAS1', usageLimit: 20 }, { code: 'XMAS2', usageLimit: 20 }] }));
}

console.log('promotionItemScope tests passed');
