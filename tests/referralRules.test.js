'use strict';

/** Refer a friend: the rules with no database (services/referrals/referralRules.js). */

const assert = require('assert');
const rules = require('../services/referrals/referralRules');
const { applyPromotionFunding } = require('../utils/promotionFunding');
const { calculateAgentCommissionAmounts } = require('../utils/agentCommission');

// ── Codes ──
{
  const code = rules.generateReferralCode();
  assert.match(code, /^JDC[A-HJ-NP-Z2-9]{6}$/, 'JDC + 6 letters/digits, no 0 O 1 I L');
  assert.ok(!/[01OIL]/.test(code.slice(3)));
  const many = new Set(Array.from({ length: 500 }, () => rules.generateReferralCode()));
  assert.ok(many.size > 495, 'codes do not repeat in practice');
  assert.strictEqual(rules.generateReferralCode(() => Buffer.from([0, 1, 2, 3, 4, 5])), 'JDCABCDEF');
  assert.strictEqual(rules.normalizeReferralCode(' jdc-abc 234 '), 'JDCABC234');
  assert.strictEqual(rules.normalizeReferralCode(null), '');
  assert.ok(rules.isReferralCodeShape('JDCABC234'));
  for (const bad of ['', 'JDC', 'JDCABC23', 'JDCABC2345', 'ABCABC234', 'JDCABC0O1', 'SUMMER10']) {
    assert.ok(!rules.isReferralCodeShape(bad), `not a referral code: ${bad}`);
  }
}

// ── Settings ──
const good = {
  enabled: true, friendDiscountMode: 'amount', friendDiscountValue: '10', friendMinOrder: '20', friendValidDays: '30',
  rewardAmount: '5', rewardMaxPerReferrer: '10', rewardExpiryDays: '', changeNote: '  Launch  ',
};
{
  const { value, warnings } = rules.validateSettings(good);
  assert.deepStrictEqual(
    { ...value },
    {
      enabled: true, friendDiscountMode: 'amount', friendDiscountValue: 10, friendMaxDiscount: null, friendMinOrder: 20,
      friendValidDays: 30, rewardAmount: 5, rewardMaxPerReferrer: 10, rewardExpiryDays: null, changeNote: 'Launch',
    }
  );
  assert.ok(Array.isArray(warnings));
  const pct = rules.validateSettings({ ...good, friendDiscountMode: 'percent', friendDiscountValue: 20, friendMaxDiscount: 15 }).value;
  assert.strictEqual(pct.friendMaxDiscount, 15);
  const amountCap = rules.validateSettings({ ...good, friendMaxDiscount: 15 }).value;
  assert.strictEqual(amountCap.friendMaxDiscount, null, 'a cap only means something for a %');
  const zeroReward = rules.validateSettings({ ...good, rewardAmount: 0 });
  assert.strictEqual(zeroReward.value.rewardAmount, 0, 'a one-sided offer (friend only) is allowed');
  assert.ok(zeroReward.warnings.length >= 1, '…with a warning');
  const noMin = rules.validateSettings({ ...good, friendMinOrder: '' }).value;
  assert.ok(noMin.friendMinOrder == null || noMin.friendMinOrder === 0);
  const leftover = rules.validateSettings({ ...good, friendDiscountValue: 30, friendMinOrder: 20 });
  assert.ok(leftover.warnings.some((w) => /not kept as credit/.test(w)), 'warns when £ off is above the smallest order');
}
const refused = [
  [{ friendDiscountMode: 'free' }, 'friendDiscountMode'],
  [{ friendDiscountValue: 0 }, 'friendDiscountValue'],
  [{ friendDiscountValue: -1 }, 'friendDiscountValue'],
  [{ friendDiscountValue: 'ten' }, 'friendDiscountValue'],
  [{ friendDiscountValue: 10.005 }, 'friendDiscountValue'],
  [{ friendDiscountValue: 5000 }, 'friendDiscountValue'],
  [{ friendDiscountMode: 'percent', friendDiscountValue: 101 }, 'friendDiscountValue'],
  [{ friendMinOrder: -1 }, 'friendMinOrder'],
  [{ friendValidDays: 0 }, 'friendValidDays'],
  [{ friendValidDays: 1.5 }, 'friendValidDays'],
  [{ friendValidDays: 366 }, 'friendValidDays'],
  [{ rewardAmount: -1 }, 'rewardAmount'],
  [{ rewardMaxPerReferrer: 0 }, 'rewardMaxPerReferrer'],
  [{ rewardMaxPerReferrer: 1001 }, 'rewardMaxPerReferrer'],
  [{ rewardExpiryDays: 0 }, 'rewardExpiryDays'],
  [{ rewardExpiryDays: 4000 }, 'rewardExpiryDays'],
];
for (const [patch, field] of refused) {
  assert.throws(() => rules.validateSettings({ ...good, ...patch }), (err) => err instanceof rules.SettingsError && err.field === field, `refused ${JSON.stringify(patch)}`);
}
assert.throws(() => rules.validateSettings({ ...good, rewardAmount: -1 }), /0 or more/);

// A new friend offer only when its values change.
{
  const cur = { friendDiscountMode: 'amount', friendDiscountValue: '10.00', friendMaxDiscount: null, friendMinOrder: '20.00' };
  assert.strictEqual(rules.offerChanged(cur, { friendDiscountMode: 'amount', friendDiscountValue: 10, friendMaxDiscount: null, friendMinOrder: 20 }), false);
  assert.strictEqual(rules.offerChanged(cur, { friendDiscountMode: 'amount', friendDiscountValue: 12, friendMaxDiscount: null, friendMinOrder: 20 }), true);
  assert.strictEqual(rules.offerChanged(cur, { friendDiscountMode: 'percent', friendDiscountValue: 10, friendMaxDiscount: null, friendMinOrder: 20 }), true);
  assert.strictEqual(rules.offerChanged(cur, { friendDiscountMode: 'amount', friendDiscountValue: 10, friendMaxDiscount: null, friendMinOrder: 25 }), true);
  assert.strictEqual(rules.offerChanged(null, {}), true);
}

// ── Labels ──
{
  const amount = { friendDiscountMode: 'amount', friendDiscountValue: 10, friendMinOrder: 20, friendValidDays: 30, rewardAmount: 5, rewardMaxPerReferrer: 10 };
  assert.strictEqual(rules.friendOfferLabel(amount, '£'), '£10 off your first order of £20 or more');
  assert.strictEqual(rules.friendOfferLabel(amount, '£', 'their'), '£10 off their first order of £20 or more');
  assert.strictEqual(rules.friendOfferLabel({ ...amount, friendMinOrder: 0 }, '£'), '£10 off your first order');
  assert.strictEqual(rules.friendOfferLabel({ ...amount, friendDiscountMode: 'percent', friendDiscountValue: 20, friendMaxDiscount: 15 }, '£'), '20% off your first order of £20 or more (up to £15)');
  assert.strictEqual(rules.friendOfferShort({ ...amount, friendDiscountValue: 7.5 }, '£'), '£7.50 off');
  assert.strictEqual(rules.rewardLabel(amount, '£'), '£5 credit');
  const terms = rules.offerTerms(amount, '£');
  assert.ok(terms[0].startsWith('Your friend gets £10 off their first order'));
  assert.ok(terms.some((t) => /up to 10 friends/.test(t)));
  assert.ok(terms.some((t) => /refunded in full/.test(t)));
  assert.ok(!rules.offerTerms({ ...amount, rewardAmount: 0 }, '£').some((t) => /You get/.test(t)), 'no reward line for a one-sided offer');
}

// ── Misuse checks ──
{
  assert.strictEqual(rules.normalizePhone('+44 7700 900123'), rules.normalizePhone('07700900123'));
  assert.strictEqual(rules.normalizeEmail('Ali.Khan+promo@GMail.com'), rules.normalizeEmail('alikhan@gmail.com'));
  assert.notStrictEqual(rules.normalizeEmail('ali.khan@outlook.com'), rules.normalizeEmail('alikhan@outlook.com'), 'dots only ignored for Gmail');
  const inviter = { phoneNum: '7700900123', email: 'ali@example.com' };
  assert.deepStrictEqual(rules.riskFlags({ referrer: inviter, referee: { phoneNum: '7700900999', email: 'sara@example.com' } }), []);
  assert.deepStrictEqual(rules.riskFlags({ referrer: inviter, referee: { phoneNum: '07700 900123', email: 'x@example.com' } }), ['same_phone']);
  assert.deepStrictEqual(rules.riskFlags({ referrer: inviter, referee: { phoneNum: '1', email: 'ALI+2@example.com' } }), ['same_email']);
  assert.deepStrictEqual(rules.riskFlags({ referrer: inviter, referee: {}, referrerDeviceIds: ['d1', 'd2'], refereeDeviceIds: ['d2'] }), ['same_device']);
  assert.deepStrictEqual(rules.riskFlags({ referrer: {}, referee: {} }), [], 'nothing known: nothing flagged');
  assert.ok(rules.sameAddress({ postalcode: 'nw11 9es', streetAddress: '223 Golders Green Road' }, { postalcode: 'NW119ES', streetAddress: '223 Golders Green Rd, London' }));
  assert.ok(!rules.sameAddress({ postalcode: 'NW11 9ES', streetAddress: '223 Golders Green Road', apartmentNumber: '1' }, { postalcode: 'NW11 9ES', streetAddress: '225 Golders Green Road', apartmentNumber: '2' }));
  assert.ok(rules.sameAddress({ lat: 51.5777, lng: -0.2074 }, { lat: 51.57771, lng: -0.20741 }), 'within 30 m');
  assert.ok(!rules.sameAddress({ lat: 51.5777, lng: -0.2074 }, { lat: 51.5781, lng: -0.2074 }), '45 m apart');
  assert.ok(!rules.sameAddress({ lat: 0, lng: 0 }, { lat: 0, lng: 0 }), 'missing points never match');
  assert.deepStrictEqual(rules.parseFlags('["same_phone"]'), ['same_phone']);
  assert.deepStrictEqual(rules.parseFlags('bad'), []);
  assert.strictEqual(rules.flagText('same_address'), "First order goes to the inviter's address");
}

// ── What the inviter sees ──
{
  assert.strictEqual(rules.friendDisplayName('Ali', 'khan'), 'Ali K.');
  assert.strictEqual(rules.friendDisplayName('Ali', ''), 'Ali');
  assert.strictEqual(rules.friendDisplayName('', ''), 'A friend');
  const p = (r) => rules.friendProgress({ status: 'active', rewardStatus: 'waiting', ...r }).key;
  assert.strictEqual(p({}), 'joined');
  assert.strictEqual(p({ expiresAt: new Date(Date.now() - 1000) }), 'expired');
  assert.strictEqual(p({ firstBookingStatusId: 3 }), 'ordered');
  assert.strictEqual(p({ firstBookingStatusId: 19 }), 'joined', 'a cancelled order is not an order');
  assert.strictEqual(p({ firstBookingStatusId: 17 }), 'completed');
  assert.strictEqual(p({ firstBookingStatusId: 17, rewardStatus: 'capped' }), 'capped');
  assert.strictEqual(p({ firstBookingStatusId: 17, rewardStatus: 'given' }), 'rewarded');
  assert.strictEqual(p({ rewardStatus: 'reversed' }), 'reversed');
  assert.strictEqual(p({ status: 'review' }), 'review');
  assert.strictEqual(p({ status: 'rejected', rewardStatus: 'none' }), 'rejected');
}

// ── The platform pays a referral discount; the shop's % comes only from the rest ──
{
  const base = calculateAgentCommissionAmounts(100, 85, 0); // shop £85, platform £15
  const onlyReferral = applyPromotionFunding(base, { promotionDiscount: 10, shopSharePercent: 50, platformOnlyDiscount: 10 });
  assert.strictEqual(onlyReferral.promotionShopShare, 0);
  assert.strictEqual(onlyReferral.agentEarning, 85);
  assert.strictEqual(onlyReferral.promotionPlatformShare, 10);
  const mixed = applyPromotionFunding(base, { promotionDiscount: 14, shopSharePercent: 50, platformOnlyDiscount: 10 });
  assert.strictEqual(mixed.promotionShopShare, 2, 'half of the other £4');
  assert.strictEqual(mixed.promotionPlatformShare, 12);
  const none = applyPromotionFunding(base, { promotionDiscount: 10, shopSharePercent: 50 });
  assert.strictEqual(none.promotionShopShare, 5, 'other offers unchanged');
  const tooMuch = applyPromotionFunding(base, { promotionDiscount: 5, shopSharePercent: 50, platformOnlyDiscount: 9 });
  assert.strictEqual(tooMuch.promotionShopShare, 0, 'never below 0');
}

// Review checks (Settings → "Check before a referral counts").
{
  assert.deepStrictEqual(rules.parseReviewChecks(null), ['same_phone', 'same_email', 'same_device', 'same_address'], 'older settings: all on');
  assert.deepStrictEqual(rules.parseReviewChecks(''), [], 'review off');
  assert.deepStrictEqual(rules.parseReviewChecks('same_device, same_phone'), ['same_phone', 'same_device']);
  assert.deepStrictEqual(rules.parseReviewChecks(['same_address', 'bogus']), ['same_address']);
  assert.deepStrictEqual(rules.applyReviewChecks(['same_device', 'same_email'], 'same_email'), ['same_email']);
  assert.deepStrictEqual(rules.applyReviewChecks(['same_device'], ''), []);
  assert.deepStrictEqual(rules.applyReviewChecks(['same_device'], null), ['same_device']);
  const base = { enabled: true, friendDiscountMode: 'amount', friendDiscountValue: 10, friendMinOrder: 20, friendValidDays: 30, rewardAmount: 5 };
  assert.ok(!('reviewChecks' in rules.validateSettings(base).value), 'left out = keep the current checks');
  const off = rules.validateSettings({ ...base, reviewChecks: [] });
  assert.deepStrictEqual(off.value.reviewChecks, []);
  assert.ok(off.warnings.some((w) => /^Review is off/.test(w)));
  assert.deepStrictEqual(rules.validateSettings({ ...base, reviewChecks: ['same_device'] }).value.reviewChecks, ['same_device']);
  assert.ok(!rules.validateSettings({ ...base, reviewChecks: ['same_device'] }).warnings.some((w) => /Review is off/.test(w)));
  assert.throws(() => rules.validateSettings({ ...base, reviewChecks: ['same_shoe'] }), (e) => e.field === 'reviewChecks' && /Unknown check: same_shoe/.test(e.message));
}

console.log('referralRules tests passed');
