'use strict';

const { buildPromotionContext } = require('../../services/promotions/contextBuilder');
const {
  evaluatePromotions,
  toCustomerView,
  getCustomerOffers,
  validateCouponCodes,
  buildOfferLabel,
} = require('../../services/promotions/promotionEngine');
const { ValidationError } = require('../../middlewares/universalErrorHandler');
const customerCredit = require('../../services/promotions/customerCreditService');
const { quoteCreditAtBooking } = require('../../services/promotions/bookingPromotionService');
const referrals = require('../../services/referrals/referralService');
const { promotion: Promotion } = require('../../models');

/** Zone from the request (query/body) or the customer's token; never trusted for anything else. */
function zoneIdOf(req) {
  const raw = req.body?.zoneId ?? req.query?.zoneId ?? req.user?.zoneId;
  const zoneId = Number(raw);
  if (!Number.isInteger(zoneId) || zoneId <= 0) throw new ValidationError('zoneId is required');
  return zoneId;
}

module.exports = {
  /** GET /customer/promotions/offers?zoneId= */
  async offers(req, res) {
    const context = await buildPromotionContext({ zoneId: zoneIdOf(req), customerId: req.user?.id });
    const offers = await getCustomerOffers(context);
    res.json({ success: true, data: offers });
  },

  /** POST /customer/promotions/validate-code { code, zoneId } */
  async validateCode(req, res) {
    const code = String(req.body?.code ?? '').trim();
    if (!code) throw new ValidationError('Enter a coupon code');
    const zoneId = zoneIdOf(req);
    // A friend's referral code (services/referrals/referralService.js): links the customer;
    // the offer then applies by itself, no code needed on the order.
    let referral;
    try {
      referral = await referrals.checkoutCode({ customerId: req.user?.id, code });
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      const errorCode = err.details?.code || 'REFERRAL_INVALID';
      return res.status(400).json({ success: false, code: errorCode, message: err.message, errors: [{ code, error: errorCode, message: err.message }] });
    }
    if (referral) {
      const promo = await Promotion.findByPk(referral.promotionId);
      return res.json({
        success: true,
        data: {
          couponCode: referral.code,
          referral: true,
          promotion: promo ? {
            id: promo.id,
            name: promo.name,
            description: promo.description,
            benefitType: promo.benefitType,
            label: buildOfferLabel(promo),
          } : null,
        },
      });
    }
    const { valid, errors } = await validateCouponCodes([code], { customerId: req.user?.id, zoneId });
    if (errors.length || !valid.size) {
      const first = errors[0] || { error: 'INVALID_CODE', message: 'Invalid code' };
      return res.status(400).json({ success: false, code: first.error, message: first.message, errors });
    }
    const [, coupon] = [...valid.entries()][0];
    const promo = coupon.promotion;
    res.json({
      success: true,
      data: {
        couponCode: coupon.code,
        promotion: {
          id: promo.id,
          name: promo.name,
          description: promo.description,
          benefitType: promo.benefitType,
          label: buildOfferLabel(promo),
        },
      },
    });
  },

  /**
   * POST /customer/promotions/evaluate
   * { zoneId, items:[{ subCategoryId | addOnServiceId, qty }], couponCodes?, paymentMethod?, collectionDate?, deliveryDate? }
   * Customer, prices, order history and clock are resolved on the server.
   */
  async evaluate(req, res) {
    const body = req.body || {};
    // Referral codes are not order codes: link the customer (best effort) and leave them out.
    const sent = body.couponCodes ?? (body.couponCode ? [body.couponCode] : []);
    const couponCodes = [];
    for (const c of Array.isArray(sent) ? sent : [sent]) {
      const hit = await referrals.checkoutCode({ customerId: req.user?.id, code: c, soft: true });
      if (!hit) couponCodes.push(c);
    }
    const context = await buildPromotionContext({
      zoneId: zoneIdOf(req),
      customerId: req.user?.id,
      items: body.items,
      couponCodes,
      paymentMethod: body.paymentMethod,
      collectionDate: body.collectionDate,
      deliveryDate: body.deliveryDate,
    });
    const result = await evaluatePromotions(context);
    res.json({ success: true, data: toCustomerView(result) });
  },

  /** GET /customer/credit?page=&limit= — credit balance (cashback) and its history. */
  async credit(req, res) {
    const customerId = req.user?.id;
    const [balance, history] = await Promise.all([
      customerCredit.getBalance(customerId),
      customerCredit.getHistory(customerId, { page: req.query?.page, limit: req.query?.limit }),
    ]);
    res.json({
      success: true,
      data: {
        ...balance,
        expiryDays: customerCredit.expiryDays() || null,
        howItWorks: 'Your credit is used first on your next order. Your card only pays the rest.',
        history,
      },
    });
  },

  /**
   * GET /customer/credit/booking-quote?zoneId=&tipAmount= — who pays the booking payment of a
   * card order in this zone: { total, creditUsed, onCard, ... }. Nothing is held.
   */
  async creditBookingQuote(req, res) {
    const tip = Number(req.query?.tipAmount ?? 0);
    if (!Number.isFinite(tip) || tip < 0) throw new ValidationError('tipAmount must be 0 or more');
    const data = await quoteCreditAtBooking({ customerId: req.user?.id, zoneId: zoneIdOf(req), tipAmount: tip });
    res.json({ success: true, data });
  },
};
