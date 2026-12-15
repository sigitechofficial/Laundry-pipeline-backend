'use strict';

const assert = require('assert');
const { calculateAgentCommissionAmounts } = require('../utils/agentCommission');
const { applyPromotionFunding, bookingPromoShopSharePercent } = require('../utils/promotionFunding');

const base = calculateAgentCommissionAmounts(100, 80, 5); // laundry £100, shop 80%, tip £5

// Platform pays all (0%): nothing moves.
{
  const r = applyPromotionFunding(base, { promotionDiscount: 10, shopSharePercent: 0 });
  assert.strictEqual(r.agentEarning, 85);
  assert.strictEqual(r.platformCommissionAmount, 20);
  assert.strictEqual(r.promotionShopShare, 0);
  assert.strictEqual(r.promotionPlatformShare, 10);
}
// Shop pays 30% of £10.
{
  const r = applyPromotionFunding(base, { promotionDiscount: 10, shopSharePercent: 30 });
  assert.strictEqual(r.laundryAgentShare, 77);
  assert.strictEqual(r.agentEarning, 82); // tip stays the shop's
  assert.strictEqual(r.platformCommissionAmount, 23);
  assert.strictEqual(r.promotionShopShare, 3);
  assert.strictEqual(r.promotionPlatformShare, 7);
  // Money adds up: shop + platform = laundry + tip.
  assert.strictEqual(+(r.agentEarning + r.platformCommissionAmount).toFixed(2), 105);
}
// Shop pays all (100%).
{
  const r = applyPromotionFunding(base, { promotionDiscount: 12.5, shopSharePercent: 100 });
  assert.strictEqual(r.promotionShopShare, 12.5);
  assert.strictEqual(r.promotionPlatformShare, 0);
  assert.strictEqual(r.agentEarning, 72.5);
}
// Never more than the shop's laundry earning.
{
  const small = calculateAgentCommissionAmounts(10, 80, 0); // shop £8
  const r = applyPromotionFunding(small, { promotionDiscount: 10, shopSharePercent: 100 });
  assert.strictEqual(r.promotionShopShare, 8);
  assert.strictEqual(r.agentEarning, 0);
  assert.strictEqual(r.promotionPlatformShare, 2);
}
// Ramp orders already share it through their base: nothing more moves.
{
  const r = applyPromotionFunding(base, { promotionDiscount: 10, shopSharePercent: 50, revenueRampStep: 2 });
  assert.strictEqual(r.promotionShopShare, 0);
  assert.strictEqual(r.agentEarning, 85);
}
// Pennies round, bad input is 0.
{
  const r = applyPromotionFunding(base, { promotionDiscount: 3.33, shopSharePercent: 33 });
  assert.strictEqual(r.promotionShopShare, 1.1);
  assert.strictEqual(applyPromotionFunding(base, { promotionDiscount: 'x', shopSharePercent: 50 }).promotionShopShare, 0);
}
// Which % a booking uses.
assert.strictEqual(bookingPromoShopSharePercent({ rateSnapshotLockedAt: new Date(), appliedPromoShopSharePercent: '40.00' }, 10), 40);
assert.strictEqual(bookingPromoShopSharePercent({ rateSnapshotLockedAt: new Date(), appliedPromoShopSharePercent: null }, 10), 0);
assert.strictEqual(bookingPromoShopSharePercent({ rateSnapshotLockedAt: null }, 25), 25);
assert.strictEqual(bookingPromoShopSharePercent({}, 150), 100);

console.log('promotionFunding tests passed');
