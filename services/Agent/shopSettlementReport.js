"use strict";

const { refundJoinSql, billGrossSql, serviceFeeKeptSql, minimumStillKeptSql } = require("../../utils/refundKinds");
const { keptMinimumSql } = require("../../utils/keptMinimum");
const sequelize = require("../../models").sequelize;
const { booking, billingDetails, bookingRefund, tip } = require("../../models");
const {
  CASH_CHANNEL_SQL,
  MIXED_CHANNEL_SQL,
} = require("../../utils/earningChannel");
const {
  emptySettlementReport,
  mapSettlementReport,
} = require("../../utils/shopSettlementReportMap");

const T = {
  bookings: booking.getTableName(),
  billing: billingDetails.getTableName(),
  refunds: bookingRefund.getTableName(),
  tips: tip.getTableName(),
};

const REFUND_JOIN = refundJoinSql(T.refunds);
// Booking-time tips only (post_complete = extra tip, settled on its own rail).
const TIP_JOIN = `
    LEFT JOIN (
      SELECT bookingId, SUM(amount) AS bookingTip
      FROM \`${T.tips}\`
      WHERE COALESCE(source, 'booking') <> 'post_complete'
      GROUP BY bookingId
    ) tp ON tp.bookingId = b.id
`;
const BOOKING_TIP = "COALESCE(tp.bookingTip, 0)";
// Full invoice value (laundry + service fee + booking tip) before discount /
// upfront credit — `bd.total` is only the balance due at invoice time.
const ORDER_TOTAL = "COALESCE(b.orderAmount, bd.total, 0)";
// Laundry / services subtotal. Agent-built invoices historically never wrote
// `categoryCharge`, so derive it from the invoice value when the column is empty.
const LAUNDRY = `COALESCE(
  NULLIF(bd.categoryCharge, 0),
  GREATEST(0, ${ORDER_TOTAL} - COALESCE(bd.serviceCharge, 0) - ${BOOKING_TIP})
)`;
// Card minimum kept when the laundry came to less (platform money, see utils/keptMinimum).
const KEPT_MINIMUM = keptMinimumSql(LAUNDRY);
// What the customer paid for the order: bill + kept minimum − refunds taken off the bill.
const NET_GROSS =
  `GREATEST(0, ${billGrossSql()} + ${KEPT_MINIMUM} - COALESCE(rf.refunded, 0))`;
// Both after refunds: what the platform still has of them.
const SERVICE_FEE = serviceFeeKeptSql();
const MINIMUM_KEPT = minimumStillKeptSql(KEPT_MINIMUM);
const STILL = `${NET_GROSS} > 0.02`;
// Card bookings pay minimum + fee + booking tip at pickup (upfront capture).
// Cash bookings pay nothing at booking. (The old formula used bd.total, which
// holds the full order value once the invoice is paid, so it was always £0.)
const PAID_AT_BOOKING = `(CASE WHEN COALESCE(b.paymentType, 'card') = 'cash' THEN 0
  ELSE LEAST(${ORDER_TOTAL} + ${KEPT_MINIMUM},
    COALESCE(bd.upfrontAmount, 0) + COALESCE(bd.serviceCharge, 0) + COALESCE(bd.prepaidTipAmount, 0))
  END)`;
// The part of it that customer credit paid (docs/CREDIT_AT_BOOKING.md); the card paid the rest.
const CREDIT_AT_BOOKING = `LEAST(${PAID_AT_BOOKING}, COALESCE(bd.creditAtBooking, 0))`;
const DRIVER_PAY =
  "(COALESCE(bd.pickupDriverEarning, 0) + COALESCE(bd.deliveryDriverEarning, 0))";
const SHOP_NET = `(CASE
  WHEN ${STILL} AND bd.agentEarning IS NOT NULL AND COALESCE(rf.refunded, 0) <= 0.02
    THEN bd.agentEarning
  WHEN ${STILL} THEN
    ${NET_GROSS}
      - COALESCE(bd.zoneAdminCommission, 0)
      - ${SERVICE_FEE}
      - ${MINIMUM_KEPT}
      - ${DRIVER_PAY}
  ELSE 0
END)`;
const PLATFORM_TAKE =
  `COALESCE(bd.zoneAdminCommission, 0) + ${SERVICE_FEE} + ${MINIMUM_KEPT}`;

/**
 * Lifetime paid-order money + card/cash customer report for one shop address.
 * Same Paid-invoice set as the settlement order list; amounts net customer refunds.
 */
async function loadShopSettlementReport(laundryShopId) {
  const addressId = parseInt(laundryShopId, 10);
  if (!Number.isFinite(addressId) || addressId <= 0) {
    return emptySettlementReport();
  }

  const [rows] = await sequelize.query(
    `
    SELECT
      COUNT(DISTINCT b.id) AS ordersPaid,
      COUNT(DISTINCT b.customerId) AS customers,

      COUNT(DISTINCT CASE WHEN ${CASH_CHANNEL_SQL} THEN b.id END) AS cashOrders,
      COUNT(DISTINCT CASE WHEN NOT (${CASH_CHANNEL_SQL}) THEN b.id END) AS cardOrders,
      COUNT(DISTINCT CASE WHEN ${MIXED_CHANNEL_SQL} THEN b.id END) AS mixedOrders,
      COUNT(DISTINCT CASE WHEN ${CASH_CHANNEL_SQL} THEN b.customerId END) AS cashCustomers,
      COUNT(DISTINCT CASE WHEN NOT (${CASH_CHANNEL_SQL}) THEN b.customerId END) AS cardCustomers,
      COUNT(DISTINCT CASE WHEN ${MIXED_CHANNEL_SQL} THEN b.customerId END) AS mixedCustomers,

      COALESCE(SUM(CASE WHEN ${STILL} THEN ${NET_GROSS} ELSE 0 END), 0) AS gross,
      COALESCE(SUM(CASE WHEN ${STILL} THEN ${LAUNDRY} ELSE 0 END), 0) AS laundry,
      COALESCE(SUM(CASE WHEN ${STILL} THEN bd.serviceCharge ELSE 0 END), 0) AS serviceFee,
      COALESCE(SUM(CASE WHEN ${STILL} THEN ${SERVICE_FEE} ELSE 0 END), 0) AS serviceFeeKept,
      COALESCE(SUM(CASE WHEN ${STILL} THEN ${MINIMUM_KEPT} ELSE 0 END), 0) AS minimumKept,
      COALESCE(SUM(CASE WHEN ${STILL} THEN bd.zoneAdminCommission ELSE 0 END), 0) AS platformCommission,
      COALESCE(SUM(CASE WHEN ${STILL} THEN ${PLATFORM_TAKE} ELSE 0 END), 0) AS platformTake,
      COALESCE(SUM(CASE WHEN ${STILL} THEN ${SHOP_NET} ELSE 0 END), 0) AS shopNet,
      COALESCE(SUM(CASE WHEN ${STILL} THEN ${DRIVER_PAY} ELSE 0 END), 0) AS driverEarnings,
      COALESCE(SUM(CASE WHEN ${STILL} THEN bd.discount ELSE 0 END), 0) AS discount,

      COALESCE(SUM(CASE WHEN ${STILL} THEN ${ORDER_TOTAL} ELSE 0 END), 0) AS orderTotal,
      COALESCE(SUM(CASE WHEN ${STILL} THEN ${KEPT_MINIMUM} ELSE 0 END), 0) AS minimumTopUp,
      COALESCE(SUM(CASE WHEN ${STILL} THEN ${BOOKING_TIP} ELSE 0 END), 0) AS bookingTips,
      COALESCE(SUM(CASE WHEN ${STILL} THEN COALESCE(rf.refunded, 0) ELSE 0 END), 0) AS refunded,
      COALESCE(SUM(CASE WHEN ${STILL} THEN ${PAID_AT_BOOKING} ELSE 0 END), 0) AS paidAtBooking,
      COALESCE(SUM(CASE WHEN ${STILL} THEN ${CREDIT_AT_BOOKING} ELSE 0 END), 0) AS creditAtBooking,
      COALESCE(SUM(CASE WHEN ${STILL} THEN COALESCE(b.rescheduleCharge, 0) ELSE 0 END), 0) AS rescheduleCharges,

      COALESCE(SUM(CASE WHEN ${STILL} AND ${CASH_CHANNEL_SQL} THEN ${NET_GROSS} ELSE 0 END), 0) AS cashGross,
      COALESCE(SUM(CASE WHEN ${STILL} AND NOT (${CASH_CHANNEL_SQL}) THEN ${NET_GROSS} ELSE 0 END), 0) AS cardGross,
      COALESCE(SUM(CASE WHEN ${STILL} AND ${MIXED_CHANNEL_SQL} THEN ${NET_GROSS} ELSE 0 END), 0) AS mixedGross,

      COALESCE(SUM(CASE WHEN ${STILL} AND ${CASH_CHANNEL_SQL} THEN ${LAUNDRY} ELSE 0 END), 0) AS cashLaundry,
      COALESCE(SUM(CASE WHEN ${STILL} AND NOT (${CASH_CHANNEL_SQL}) THEN ${LAUNDRY} ELSE 0 END), 0) AS cardLaundry,
      COALESCE(SUM(CASE WHEN ${STILL} AND ${MIXED_CHANNEL_SQL} THEN ${LAUNDRY} ELSE 0 END), 0) AS mixedLaundry,

      COALESCE(SUM(CASE WHEN ${STILL} AND ${CASH_CHANNEL_SQL} THEN ${SERVICE_FEE} ELSE 0 END), 0) AS cashServiceFee,
      COALESCE(SUM(CASE WHEN ${STILL} AND NOT (${CASH_CHANNEL_SQL}) THEN ${SERVICE_FEE} ELSE 0 END), 0) AS cardServiceFee,
      COALESCE(SUM(CASE WHEN ${STILL} AND ${MIXED_CHANNEL_SQL} THEN ${SERVICE_FEE} ELSE 0 END), 0) AS mixedServiceFee,

      COALESCE(SUM(CASE WHEN ${STILL} AND ${CASH_CHANNEL_SQL} THEN bd.zoneAdminCommission ELSE 0 END), 0) AS cashCommission,
      COALESCE(SUM(CASE WHEN ${STILL} AND NOT (${CASH_CHANNEL_SQL}) THEN bd.zoneAdminCommission ELSE 0 END), 0) AS cardCommission,
      COALESCE(SUM(CASE WHEN ${STILL} AND ${MIXED_CHANNEL_SQL} THEN bd.zoneAdminCommission ELSE 0 END), 0) AS mixedCommission,

      COALESCE(SUM(CASE WHEN ${STILL} AND ${CASH_CHANNEL_SQL} THEN ${PLATFORM_TAKE} ELSE 0 END), 0) AS cashPlatformTake,
      COALESCE(SUM(CASE WHEN ${STILL} AND NOT (${CASH_CHANNEL_SQL}) THEN ${PLATFORM_TAKE} ELSE 0 END), 0) AS cardPlatformTake,
      COALESCE(SUM(CASE WHEN ${STILL} AND ${MIXED_CHANNEL_SQL} THEN ${PLATFORM_TAKE} ELSE 0 END), 0) AS mixedPlatformTake,

      COALESCE(SUM(CASE WHEN ${STILL} AND ${CASH_CHANNEL_SQL} THEN ${SHOP_NET} ELSE 0 END), 0) AS cashShopNet,
      COALESCE(SUM(CASE WHEN ${STILL} AND NOT (${CASH_CHANNEL_SQL}) THEN ${SHOP_NET} ELSE 0 END), 0) AS cardShopNet,
      COALESCE(SUM(CASE WHEN ${STILL} AND ${MIXED_CHANNEL_SQL} THEN ${SHOP_NET} ELSE 0 END), 0) AS mixedShopNet
    FROM \`${T.bookings}\` b
    INNER JOIN \`${T.billing}\` bd ON bd.bookingId = b.id AND bd.paymentStatus = 'Paid'
    ${REFUND_JOIN}
    ${TIP_JOIN}
    WHERE b.laundryShopId = :addressId
      AND b.deletedAt IS NULL
    `,
    { replacements: { addressId } }
  );

  return mapSettlementReport(rows && rows[0]);
}

module.exports = {
  loadShopSettlementReport,
};
