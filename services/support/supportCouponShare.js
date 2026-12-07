'use strict';

/**
 * Coupons given from a support ticket where the shop pays part of the cost.
 *
 * Promotion discounts never lower a shop's commission (the platform funds them), so a
 * platform-paid ticket coupon needs nothing here. When the admin chose Shop or Both, the
 * compensation row holds the shop's percentage of each discount (shopSharePercent). Each
 * time an order uses the code (redemption COMMITTED) the shop's part of that order's
 * discount is taken off its earnings with an admin settlement debit; when that redemption
 * is reversed (full refund) the same amount is credited back. One wallet row per
 * redemption and direction: the description is the idempotency key.
 *
 * Called from redemptionService inside its transaction; a failure is logged and never
 * blocks the customer's checkout.
 */

const { couponShopShareOf } = require('./supportCompensationRules');

function describe(comp, ticketNumber, redemption, reversed) {
  const pct = Number(comp.shopSharePercent);
  const base = `Support ticket ${ticketNumber}: coupon ${comp.couponCode} shop share ${pct}% [redemption ${redemption.id}]`;
  return reversed ? `${base} reversed` : base;
}

async function compensationFor(redemption, transaction) {
  if (!redemption?.couponCodeId) return null;
  const { supportTicketCompensation, supportTicket } = require('../../models');
  const comp = await supportTicketCompensation.findOne({
    where: { couponCodeId: redemption.couponCodeId, kind: 'coupon', status: 'done' },
    transaction,
  });
  if (!comp || !(Number(comp.shopSharePercent) > 0) || !comp.shopUserId) return null;
  const ticket = await supportTicket.findByPk(comp.ticketId, { attributes: ['id', 'ticketNumber'], transaction });
  return { comp, ticketNumber: ticket?.ticketNumber || `#${comp.ticketId}` };
}

async function post(redemption, transaction, reversed) {
  const found = await compensationFor(redemption, transaction);
  if (!found) return null;
  const { comp, ticketNumber } = found;
  const amount = couponShopShareOf(redemption.discountAmount, comp.shopSharePercent);
  if (!(amount > 0)) return null;
  const { wallet } = require('../../models');
  const { ADMIN_SETTLEMENT_REFERENCE } = require('../Agent/agentWalletService');
  const description = describe(comp, ticketNumber, redemption, reversed).slice(0, 255);
  const where = { userId: comp.shopUserId, referenceType: ADMIN_SETTLEMENT_REFERENCE, description };
  const existing = await wallet.findOne({ where, attributes: ['id'], transaction });
  if (existing) return existing;
  if (reversed) {
    // Only give back what was taken.
    const taken = await wallet.findOne({
      where: { ...where, description: describe(comp, ticketNumber, redemption, false).slice(0, 255) },
      attributes: ['id', 'amount'],
      transaction,
    });
    if (!taken) return null;
  }
  return wallet.create(
    {
      userId: comp.shopUserId,
      bookingId: null,
      referenceType: ADMIN_SETTLEMENT_REFERENCE,
      amount,
      currency: comp.currency,
      type: reversed ? 'credit' : 'debit',
      status: 'completed',
      description,
      reviewedByAdminId: comp.adminId || null,
      reviewedAt: new Date(),
      adminNote: `Support ticket ${ticketNumber}: shop pays ${Number(comp.shopSharePercent)}% of coupon ${comp.couponCode}${redemption.bookingId ? ` (order booking #${redemption.bookingId})` : ''}`.slice(0, 500),
    },
    { transaction }
  );
}

async function safely(fn, redemption, label) {
  try {
    return await fn();
  } catch (err) {
    console.error(`[support coupon share] ${label} redemption ${redemption?.id} failed:`, err?.message || err);
    return null;
  }
}

/** A redemption of a ticket coupon was committed (the order was paid with it). */
function onRedemptionCommitted(redemption, transaction) {
  return safely(() => post(redemption, transaction, false), redemption, 'commit');
}

/** A committed redemption was reversed (full refund): give the shop its share back. */
function onRedemptionReversed(redemption, transaction) {
  return safely(() => post(redemption, transaction, true), redemption, 'reverse');
}

/** Shop cost so far of a ticket coupon (debits − credits), for the ticket's totals. */
async function shopCostSoFar(comp, ticketNumber) {
  if (!comp.couponCode || !(Number(comp.shopSharePercent) > 0) || !comp.shopUserId) return 0;
  const { wallet, Sequelize } = require('../../models');
  const { Op } = Sequelize;
  const { ADMIN_SETTLEMENT_REFERENCE } = require('../Agent/agentWalletService');
  const prefix = `Support ticket ${ticketNumber}: coupon ${comp.couponCode} shop share`;
  const rows = await wallet.findAll({
    where: { userId: comp.shopUserId, referenceType: ADMIN_SETTLEMENT_REFERENCE, status: 'completed', description: { [Op.like]: `${prefix}%` } },
    attributes: ['type', 'amount'],
    raw: true,
  });
  const minor = rows.reduce((s, r) => s + Math.round(Number(r.amount) * 100) * (r.type === 'debit' ? 1 : -1), 0);
  return minor / 100;
}

module.exports = { onRedemptionCommitted, onRedemptionReversed, shopCostSoFar, describe };
