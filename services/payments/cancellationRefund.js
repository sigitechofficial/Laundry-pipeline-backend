'use strict';

/**
 * Card money given back by a cancellation (customer cancel, or the last missed collection).
 * Those refunds go to Stripe and the customer's ledger (wallets, `customer_refund`), not to
 * booking_refunds, which holds admin refunds only. An admin refund on the same order is added to
 * the same ledger row, so its card part is taken off here.
 */
const { Op } = require('sequelize');

const round = (n) => Math.round((Number(n) || 0) * 100) / 100;
const CANCEL_TEXT = /refund for cancelled booking/i; // see cancelBookingService.processRefund

/** Card money of one admin refund (booking_refunds row). */
function cardPartOf(refund) {
  let parts = refund.paymentAllocations;
  if (typeof parts === 'string') {
    try { parts = JSON.parse(parts); } catch (_) { parts = null; } // MariaDB returns JSON as text
  }
  if (Array.isArray(parts) && parts.length) {
    return round(parts
      .filter((p) => p.channel === 'card' && p.status !== 'failed')
      .reduce((s, p) => s + (Number(p.amount) || 0), 0));
  }
  return refund.channel === 'card' ? round(refund.amount) : 0;
}

/** @returns {{ byCancellation: number, byAdmin: number }} card money given back on the order */
async function cardRefundsOf(bookingId) {
  const { wallet, bookingRefund } = require('../../models');
  const [row, admin] = await Promise.all([
    wallet.findOne({
      where: { bookingId, referenceType: 'customer_refund', status: 'completed' },
      attributes: ['amount', 'description'],
      raw: true,
    }),
    bookingRefund.findAll({
      where: { bookingId, status: { [Op.in]: ['succeeded', 'partial_failed'] } },
      attributes: ['amount', 'channel', 'paymentAllocations'],
      raw: true,
    }),
  ]);
  const byAdmin = round(admin.reduce((s, r) => s + cardPartOf(r), 0));
  const byCancellation = row && CANCEL_TEXT.test(row.description || '')
    ? Math.max(0, round(Number(row.amount) - byAdmin))
    : 0;
  return { byCancellation, byAdmin };
}

module.exports = { cardRefundsOf, cardPartOf };
