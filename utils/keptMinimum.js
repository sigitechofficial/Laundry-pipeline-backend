'use strict';

/**
 * Card orders pay the zone minimum at booking (billingDetails.upfrontAmount). When the
 * laundry comes to less, the difference is kept (not refunded): the bill shows it as
 * "Minimum order top-up" (utils/invoiceBill.js). The shop's share is worked out on the
 * laundry only, so the kept top-up is platform money.
 *
 * Card: kept = max(0, minimum − laundry). (The bill caps it at paid − total, which is
 * minimum − laundry + discount, so the cap never applies.) Cash orders already bill
 * max(laundry, minimum), so nothing is kept on top.
 */

function money(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function keptMinimumTopUp({ paymentType, upfrontAmount, laundry }) {
  if (String(paymentType || 'card').toLowerCase() === 'cash') return 0;
  return money(Math.max(0, money(upfrontAmount) - money(laundry)));
}

/**
 * SQL for the same amount (aliases b = bookings, bd = billingDetails).
 * @param {string} laundrySql laundry subtotal expression
 */
function keptMinimumSql(laundrySql = 'COALESCE(bd.categoryCharge, 0)') {
  return `(CASE WHEN COALESCE(b.paymentType, 'card') = 'cash' THEN 0
    ELSE GREATEST(0, COALESCE(bd.upfrontAmount, 0) - (${laundrySql})) END)`;
}

/**
 * Order total for a PAID order as the shop app lists it (billingDetail.total), with the
 * two cases that stored total gets wrong put right:
 * - on-hold pieces returned uncleaned after payment (repriced refund): the invoice writer
 *   stored the £0 balance due, so use the order value (orderAmount) instead;
 * - card laundry below the minimum: add the kept minimum the customer paid.
 * Returns null when the stored total should be left as it is (not paid yet).
 */
function paidOrderTotal({
  paymentStatus,
  paymentType,
  total,
  orderAmount,
  upfrontAmount,
  categoryCharge,
  serviceCharge,
  repriced = false,
}) {
  if (String(paymentStatus || '').toLowerCase() !== 'paid') return null;
  const stored = total != null && total !== '' ? money(total) : money(orderAmount);
  const gross = repriced ? Math.max(stored, money(orderAmount)) : stored;
  const laundry =
    money(categoryCharge) > 0
      ? money(categoryCharge)
      : money(Math.max(0, money(orderAmount) - money(serviceCharge)));
  return money(gross + keptMinimumTopUp({ paymentType, upfrontAmount, laundry }));
}

module.exports = { keptMinimumTopUp, keptMinimumSql, paidOrderTotal };
