"use strict";

const { refundJoinSql, billGrossSql } = require("./refundKinds");
const { COLLECTED_SQL } = require("../constants/bookingStatusIds");

/**
 * Per-shop collected revenue: invoice/order total minus customer refunds.
 * Pending, cancelled, and fully refunded bookings do not count.
 *
 * @param {string} addressIdExpr SQL expression for laundryShopId, e.g. `addressDb.id`
 */
function shopCollectedNetRevenueSql(addressIdExpr) {
  const shopId = addressIdExpr || "addressDb.id";
  return `(
    SELECT ROUND(COALESCE(SUM(GREATEST(0,
      ${billGrossSql()} - COALESCE(rf.refunded, 0)
    )), 0), 2)
    FROM bookings AS b
    LEFT JOIN billingDetails AS bd ON bd.bookingId = b.id
    ${refundJoinSql('booking_refunds')}
    WHERE b.laundryShopId = ${shopId}
      AND b.deletedAt IS NULL
      AND b.bookingStatusId IN (${COLLECTED_SQL})
      AND GREATEST(0, ${billGrossSql()} - COALESCE(rf.refunded, 0)) > 0.02
  )`;
}

module.exports = {
  shopCollectedNetRevenueSql,
};
