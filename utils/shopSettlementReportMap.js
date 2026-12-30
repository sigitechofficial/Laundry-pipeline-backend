"use strict";

const { money } = require("../services/Admin/shopRevenuePeriod");
const { customersWhoUsedBoth } = require("./earningChannel");

function emptyChannelMoney() {
  return {
    orders: 0,
    customers: 0,
    gross: 0,
    laundry: 0,
    serviceFee: 0,
    platformCommission: 0,
    platformTake: 0,
    shopNet: 0,
  };
}

function emptySettlementReport() {
  return {
    ordersPaid: 0,
    customers: 0,
    customersWhoUsedBoth: 0,
    laundry: 0,
    serviceFee: 0,
    serviceFeeKept: 0,
    minimumKept: 0,
    platformCommission: 0,
    platformTake: 0,
    shopNet: 0,
    driverEarnings: 0,
    discount: 0,
    gross: 0,
    orderTotal: 0,
    bookingTips: 0,
    refunded: 0,
    minimumTopUp: 0,
    paidAtBooking: 0,
    creditAtBooking: 0,
    rescheduleCharges: 0,
    customersPaidNet: 0,
    card: emptyChannelMoney(),
    cash: emptyChannelMoney(),
    mixed: emptyChannelMoney(),
  };
}

function channelFrom(row, prefix) {
  return {
    orders: Number(row[`${prefix}Orders`] || 0),
    customers: Number(row[`${prefix}Customers`] || 0),
    gross: money(row[`${prefix}Gross`]),
    laundry: money(row[`${prefix}Laundry`]),
    serviceFee: money(row[`${prefix}ServiceFee`]),
    platformCommission: money(row[`${prefix}Commission`]),
    platformTake: money(row[`${prefix}PlatformTake`]),
    shopNet: money(row[`${prefix}ShopNet`]),
  };
}

function mapSettlementReport(row) {
  if (!row) return emptySettlementReport();
  const cash = channelFrom(row, "cash");
  const card = channelFrom(row, "card");
  const mixed = channelFrom(row, "mixed");
  const customers = Number(row.customers || 0);
  const discount = money(row.discount);
  const refunded = money(row.refunded);
  const minimumTopUp = money(row.minimumTopUp);
  const gross = money(row.gross);
  // The stored bill is already after the discount, so the invoice value is built back up from
  // what customers paid (taking the discount off the stored bill would count it twice).
  const orderTotal = money(gross + refunded + discount - minimumTopUp);
  return {
    ordersPaid: Number(row.ordersPaid || 0),
    customers,
    customersWhoUsedBoth: customersWhoUsedBoth(
      cash.customers,
      card.customers,
      customers
    ),
    laundry: money(Math.max(0, orderTotal - money(row.serviceFee) - money(row.bookingTips))),
    // serviceFee = charged to customers; serviceFeeKept / minimumKept = left after refunds.
    serviceFee: money(row.serviceFee),
    serviceFeeKept: money(row.serviceFeeKept ?? row.serviceFee),
    minimumKept: money(row.minimumKept ?? row.minimumTopUp),
    platformCommission: money(row.platformCommission),
    platformTake: money(row.platformTake),
    shopNet: money(row.shopNet),
    driverEarnings: money(row.driverEarnings),
    discount,
    gross,
    // Reconciliation: invoice value → what customers actually paid.
    orderTotal,
    bookingTips: money(row.bookingTips),
    refunded,
    paidAtBooking: money(row.paidAtBooking),
    // Of paidAtBooking: paid with customer credit, not by card.
    creditAtBooking: money(row.creditAtBooking),
    rescheduleCharges: money(row.rescheduleCharges),
    // Card minimum kept when the laundry came to less (platform money).
    minimumTopUp,
    customersPaidNet: gross,
    card,
    cash,
    mixed,
  };
}

module.exports = {
  emptyChannelMoney,
  emptySettlementReport,
  mapSettlementReport,
};
