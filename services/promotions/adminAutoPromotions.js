'use strict';

/**
 * An admin adds items to a booked order (Edit order): the automatic promotions that are
 * live now and are for those items apply, as they would on a new order.
 *
 * A booking holds the automatic promotions that were live when it was placed, and its bill
 * is priced from those holds only. An offer that started (or was switched on again) later
 * was therefore never on the order, whatever the admin added. This holds it.
 *
 * Rules:
 * - Only offers the edit makes worth more: an edit that adds nothing for the offer
 *   (address, notes, fewer items) never brings a new discount onto an old order.
 * - Unpaid, open orders only, like a code the admin adds (adminOrderCode.orderProblem).
 * - The customer's limits, the offer's limits and its budget count, as at checkout.
 * - An offer that was already on this order once is left as it is: an admin who removed it
 *   does not get it back on the next save.
 * - Offers that do not combine: the better one wins, but a code on the order is never
 *   pushed out by an automatic offer.
 */

const {
  promotionRedemption: Redemption,
  promotionAuditLog: AuditLog,
} = require('../../models');
const { evaluateBookingEligibility, evaluatePromotions, loadHeldPromotions } = require('./promotionEngine');
const { buildPromotionContext } = require('./contextBuilder');
const { holdEstimateMinor } = require('./benefitHandlers');
const { fromMinor } = require('./moneyUtils');
const { loadBooking, orderProblem } = require('./adminOrderCode');
const { pickAutomatic } = require('./pickAutomatic');
const ledger = require('./redemptionService');

const HELD = ['RESERVED', 'COMMITTED'];

/**
 * Call it after the edited lines are saved and before the bill is priced again.
 * @param {{ bookingId: number, linesBefore: Array, actorId?: number|null }} p
 *   linesBefore = invoiceLineItems(bookingId) read before the edit
 * @returns {Promise<Array<{ promotionId: number, name: string, amount: number, cashback: number }>>}
 */
async function attachAutomaticAfterEdit({ bookingId, linesBefore, actorId = null }) {
  const b = await loadBooking(bookingId);
  if (await orderProblem(b)) return [];

  const context = await buildPromotionContext({
    zoneId: b.zoneId, customerId: b.customerId, couponCodes: [],
    paymentMethod: b.paymentType || null, collectionDate: b.collectionDate, deliveryDate: b.deliveryDate,
    customerAsOf: { excludeBookingId: b.id },
  });
  const [{ eligible }, rows] = await Promise.all([
    evaluateBookingEligibility(context),
    Redemption.findAll({ where: { bookingId: b.id } }),
  ]);
  const seen = new Set(rows.map((r) => Number(r.promotionId)));
  const live = new Map(eligible.map(({ promotion }) => [Number(promotion.id), promotion]));
  const candidateIds = [...live.keys()].filter((id) => !seen.has(id));
  if (!candidateIds.length) return [];

  const holds = rows.filter((r) => HELD.includes(r.status));
  const heldIds = [...new Set(holds.map((h) => Number(h.promotionId)))];
  const coupons = new Map(holds.filter((h) => h.couponCodeId)
    .map((h) => [Number(h.promotionId), { id: h.couponCodeId, code: h.couponCode }]));
  const promotions = await loadHeldPromotions([...heldIds, ...candidateIds], b.zoneId);

  // Priced as the invoice prices it (as of the booking).
  const { invoiceLineItems, invoicePricingContext } = require('./bookingPromotionService');
  const pricer = async (lineItems) => {
    if (!lineItems?.length) return async () => [];
    const pricing = await invoicePricingContext(b, lineItems);
    return async (ids) => (await evaluatePromotions(pricing, {
      promotions: promotions.filter((p) => ids.includes(Number(p.id))),
      coupons,
    })).applied;
  };
  const picked = await pickAutomatic({
    candidateIds,
    heldIds,
    codeIds: [...coupons.keys()],
    price: await pricer(await invoiceLineItems(b.id)),
    priceBefore: await pricer(linesBefore),
  });

  const added = [];
  for (const a of picked) {
    const promotionId = Number(a.promotionId);
    const promotion = live.get(promotionId);
    const zoneOverride = (promotion.zoneOverrides || [])
      .find((zo) => Number(zo.zoneId) === Number(b.zoneId) && zo.isActive !== false) || null;
    try {
      const row = await ledger.reserveRedemption({
        promotionId,
        customerId: b.customerId,
        couponCode: null,
        zoneId: b.zoneId,
        bookingId: b.id,
        estimatedAmount: fromMinor(holdEstimateMinor(promotion, zoneOverride, context.zone?.minOrderMinor)),
        idempotencyKey: ledger.bookingReservationKey(b.id, promotionId), // one hold, also when saved twice at once
      });
      await AuditLog.create({
        entityType: 'redemption',
        entityId: row.id,
        action: 'added_to_order',
        actorId,
        actorType: 'admin',
        reason: 'Automatic offer applied to items added in Edit order',
        newValue: { bookingId: Number(b.id), promotionId },
      }).catch((err) => console.error('[promotions] audit write failed', err.message));
      added.push({ promotionId, name: promotion.name, amount: fromMinor(a.totalSavingMinor || 0), cashback: fromMinor(a.cashbackMinor || 0) });
    } catch (err) {
      // The last use was just taken: the order is saved without this offer.
      console.warn(`[promotions] booking ${b.id}: automatic promotion ${promotionId} not held`, err.code || err.message);
    }
  }
  return added;
}

module.exports = { attachAutomaticAfterEdit };
