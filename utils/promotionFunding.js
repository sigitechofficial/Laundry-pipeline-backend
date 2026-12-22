/**
 * Who pays a promotion's discount: the platform (admin), the shop, or both.
 *
 * The shop's commission is worked out on the laundry before the discount, so by default
 * the platform pays the whole discount. With a shop share (runtime setting
 * promotionShopSharePercent, frozen on the booking when the shop accepts), that % of the
 * promotion discount on the bill is moved from the shop's earning to the platform:
 *
 *   laundry £100, shop 80% → shop £80, platform £20; promotion £10 off, shop pays 30%:
 *   shop £80 − £3 = £77, platform £20 + £3 = £23, and the platform still gives the £10
 *   off, so it really keeps £13 (paid £7 of the discount) and the shop paid £3.
 *
 * - Only the promotion discount on the bill counts: cashback and customer credit spent
 *   stay the platform's.
 * - The shop never pays more than its laundry earning on the order (never below £0).
 * - New-shop ramp orders (step 1–3) already share the discount through their commission
 *   base (laundry after discount), so nothing more is moved on them.
 * - A referral offer's discount (platformOnlyDiscount, services/referrals) is always the
 *   platform's: the shop's % is taken only from the rest.
 */

function round2(n) {
  return parseFloat((Number(n) || 0).toFixed(2));
}

function clampPercent(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(100, Math.max(0, n));
}

const isRampOrder = (step) => [1, 2, 3].includes(Number(step));

/**
 * @param {object} amounts from calculateAgentCommissionAmounts
 * @param {{ promotionDiscount: number, shopSharePercent: number, revenueRampStep?: number|null, platformOnlyDiscount?: number }} opts
 * @returns {object} amounts with the shop's part moved, plus promotionShopShare /
 *   promotionPlatformShare / promotionShopSharePercent
 */
function applyPromotionFunding(amounts, { promotionDiscount, shopSharePercent, revenueRampStep = null, platformOnlyDiscount = 0 } = {}) {
  const discount = Math.max(0, round2(promotionDiscount));
  const shared = Math.max(0, round2(discount - Math.max(0, Number(platformOnlyDiscount) || 0)));
  const pct = isRampOrder(revenueRampStep) ? 0 : clampPercent(shopSharePercent);
  const laundryShare = Math.max(0, Number(amounts?.laundryAgentShare) || 0);
  const shopShare = Math.min(laundryShare, round2((shared * pct) / 100));
  return {
    ...amounts,
    laundryAgentShare: round2(laundryShare - shopShare),
    agentEarning: round2((Number(amounts?.agentEarning) || 0) - shopShare),
    platformCommissionAmount: round2((Number(amounts?.platformCommissionAmount) || 0) + shopShare),
    promotionShopShare: shopShare,
    promotionPlatformShare: round2(discount - shopShare),
    promotionShopSharePercent: pct,
  };
}

/**
 * The shop's % for a booking: frozen on accepted orders (null there = accepted before the
 * setting existed → 0, the platform paid it all), else the live setting.
 */
function bookingPromoShopSharePercent(bookingPlain, livePercent) {
  if (bookingPlain?.rateSnapshotLockedAt) {
    const v = bookingPlain.appliedPromoShopSharePercent;
    return v == null || v === '' ? 0 : clampPercent(v);
  }
  return clampPercent(livePercent);
}

module.exports = { applyPromotionFunding, bookingPromoShopSharePercent, isRampOrder };
