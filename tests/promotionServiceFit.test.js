'use strict';
/**
 * A code for some services only is turned away at booking when the order has none of
 * them (live test 15 Dec 2026: a Dry Clean code was accepted on a Wash & Iron order).
 * Pure (no models), so it runs in CI.
 */
const assert = require('assert');
const { servicesOfferNeeds, missingService, missingServiceMessage, categoryIdsToLookUp } = require('../services/promotions/serviceFit');

const WDF = 24;
const WASH_IRON = 25;
const DRY_CLEAN = 26;
const names = { [WDF]: 'Wash, Dry and Fold', [WASH_IRON]: 'Wash & Iron', [DRY_CLEAN]: 'Dry Clean' };
const nameOf = (id) => names[id];

// Live promo 41 shape: service discount on Dry Clean.
const dryClean = { benefitType: 'service_discount', targetType: 'service', targetIds: [DRY_CLEAN], benefitConfig: { addOns: 'exclude' }, conditions: [] };
assert.deepStrictEqual(servicesOfferNeeds(dryClean), [DRY_CLEAN]);
const miss = missingService(dryClean, [WASH_IRON]);
assert.deepStrictEqual(miss, { kind: 'target', serviceIds: [DRY_CLEAN] });
assert.strictEqual(missingServiceMessage(miss, nameOf), 'This code is for Dry Clean only. Add Dry Clean to your order to use it.');
assert.strictEqual(missingService(dryClean, [WASH_IRON, DRY_CLEAN]), null, 'order with Dry Clean is fine');
assert.strictEqual(missingService(dryClean, []), null, 'services unknown (older app): decide at invoice');
assert.strictEqual(missingService(dryClean, undefined), null);

// Live promo 38 shape: two services, JSON text column (MariaDB).
const two = { benefitType: 'service_discount', targetType: 'service', targetIds: JSON.stringify([WDF, WASH_IRON]), conditions: [] };
assert.strictEqual(missingService(two, [WASH_IRON]), null);
assert.strictEqual(missingServiceMessage(missingService(two, [DRY_CLEAN]), nameOf),
  'This code is for Wash, Dry and Fold or Wash & Iron only. Add Wash, Dry and Fold or Wash & Iron to your order to use it.');

// Whole-order and all-items offers never need a service.
assert.strictEqual(servicesOfferNeeds({ benefitType: 'percentage_off', targetType: 'all' }), null);
assert.strictEqual(missingService({ benefitType: 'percentage_off', conditions: [] }, [WASH_IRON]), null);

// Items limited to services (quick form onlyServiceIds).
const items = { benefitType: 'item_discount', targetType: 'subCategory', targetIds: [501], benefitConfig: JSON.stringify({ onlyServiceIds: [DRY_CLEAN] }) };
assert.deepStrictEqual(servicesOfferNeeds(items), [DRY_CLEAN]);
// Items in any service: cannot tell at booking.
assert.strictEqual(servicesOfferNeeds({ benefitType: 'item_discount', targetType: 'subCategory', targetIds: [501] }), null);

// Category offer: service from the category map; unknown category does not block.
const cat = { benefitType: 'category_discount', targetType: 'category', targetIds: [70, 71] };
assert.deepStrictEqual(categoryIdsToLookUp(cat), [70, 71]);
assert.deepStrictEqual(servicesOfferNeeds(cat, new Map([[70, DRY_CLEAN], [71, DRY_CLEAN]])), [DRY_CLEAN]);
assert.strictEqual(servicesOfferNeeds(cat, new Map([[70, DRY_CLEAN]])), null);
assert.deepStrictEqual(categoryIdsToLookUp(dryClean), []);

// Bulk price: only when every deal names services.
assert.deepStrictEqual(servicesOfferNeeds({ benefitType: 'bundle', benefitConfig: { deals: [{ serviceIds: [WASH_IRON] }, { serviceIds: [WDF] }] } }), [WASH_IRON, WDF]);
assert.strictEqual(servicesOfferNeeds({ benefitType: 'bundle', benefitConfig: { deals: [{ serviceIds: [WASH_IRON] }, { itemIds: [5] }] } }), null);

// "Only if the order includes Dry Clean" rule on a whole-order offer.
const needsDc = { benefitType: 'percentage_off', conditions: [{ conditionType: 'SERVICE', operator: 'in', logicGroup: 'ALL', value: JSON.stringify([DRY_CLEAN]) }] };
const reqMiss = missingService(needsDc, [WASH_IRON]);
assert.deepStrictEqual(reqMiss, { kind: 'required', serviceIds: [DRY_CLEAN] });
assert.strictEqual(missingServiceMessage(reqMiss, nameOf), 'This offer is only for orders that include Dry Clean. Add Dry Clean to your order to use it.');
assert.strictEqual(missingService(needsDc, [DRY_CLEAN]), null);
// ANY group / not_in rules are not "must include".
assert.strictEqual(missingService({ conditions: [{ conditionType: 'SERVICE', operator: 'in', logicGroup: 'ANY', value: [DRY_CLEAN] }] }, [WASH_IRON]), null);
assert.strictEqual(missingService({ conditions: [{ conditionType: 'SERVICE', operator: 'not_in', value: [DRY_CLEAN] }] }, [WASH_IRON]), null);

// No name found: still a sentence.
assert.strictEqual(missingServiceMessage(miss, () => null), 'This code is for a service this offer covers only. Add a service this offer covers to your order to use it.');

console.log('promotionServiceFit: all passed');
