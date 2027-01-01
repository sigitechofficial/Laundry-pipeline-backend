'use strict';

/**
 * Figures of one order in the shop's Order History (pure).
 *  - bookings.subTotal holds the whole bill (service fee included); the app shows it as
 *    "Laundry subtotal", so it gets the laundry only.
 *  - bags: what the driver counted at collection when the booking itself has none.
 *  - cancelled without an invoice: nothing was cleaned, so the order has no price.
 */
const CANCELLED = 19;
const num = (v) => Number(v) || 0;

function historyOrderFigures(order, countedBags = 0) {
  const out = {};
  const billing = order.billingDetail;
  const invoiced = ['finalized', 'draft'].includes(order.invoiceStatus);
  if (Number(order.bookingStatusId) === CANCELLED && !invoiced) {
    out.subTotal = 0;
    if (billing && billing.total != null) out.billingDetail = { ...billing, total: '0.00' };
  } else if (billing && num(billing.categoryCharge) > 0 && num(order.subTotal) > 0) {
    out.subTotal = num(billing.categoryCharge);
  }
  if (num(order.totalBags) <= 0 && num(countedBags) > 0) out.totalBags = num(countedBags);
  return out;
}

module.exports = { historyOrderFigures };
