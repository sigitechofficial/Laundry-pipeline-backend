'use strict';

/**
 * Two kinds of customer refund:
 * - "repriced": the bill itself went down first (on-hold pieces returned uncleaned, or an
 *   invoice lowered after payment), and the card overpayment was given back. The order's
 *   stored total already excludes this money, so it must not be taken off a second time.
 * - every other refund (admin goodwill, missed pickup, full refund): taken off the bill.
 *
 * Repriced refunds are the ones issued by onHoldRemovalRefundService.refundCardOverpayment;
 * their idempotency keys start with these prefixes (retries keep the prefix).
 */
const REPRICED_KEY_PREFIXES = ['onhold-removal-', 'reprice-'];

function isRepricedRefund(row) {
  const key = String(row?.idempotencyKey || '');
  return REPRICED_KEY_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/** SQL condition on a booking_refunds row (alias optional, e.g. "br"). */
function repricedRefundSql(alias = '') {
  const col = alias ? `${alias}.idempotencyKey` : 'idempotencyKey';
  return `(${REPRICED_KEY_PREFIXES.map((p) => `${col} LIKE '${p}%'`).join(' OR ')})`;
}

/**
 * LEFT JOIN alias `rf` per booking: `refunded` = refunds taken off the bill,
 * `repricedRefunded` = overpayment given back after the bill itself went down.
 * Booking credit given back counts too: it was money paid for the order, like the card part.
 */
function refundJoinSql(table = 'booking_refunds') {
  const repriced = repricedRefundSql();
  return `
    LEFT JOIN (
      SELECT bookingId,
        SUM(CASE WHEN ${repriced} THEN 0 ELSE amount + COALESCE(creditReturned, 0) END) AS refunded,
        SUM(CASE WHEN ${repriced} THEN amount ELSE 0 END) AS repricedRefunded
      FROM \`${table}\`
      WHERE status IN ('succeeded', 'partial_failed')
        AND deletedAt IS NULL
      GROUP BY bookingId
    ) rf ON rf.bookingId = b.id
`;
}

/**
 * The order's bill value for reports (aliases b = bookings, bd = billingDetails, rf above).
 * When the bill went down after it was paid (on-hold pieces returned uncleaned), the
 * invoice writer stores the balance due (£0) in bd.total, while b.orderAmount keeps
 * the new order value — so use the larger of the two for those orders.
 */
function billGrossSql() {
  return `(CASE WHEN COALESCE(rf.repricedRefunded, 0) > 0
    THEN GREATEST(COALESCE(bd.total, 0), COALESCE(b.orderAmount, 0))
    ELSE COALESCE(bd.total, b.orderAmount, 0) END)`;
}

/**
 * Per booking: { refunded, repricedRefunded } from booking_refunds rows
 * ({ bookingId, amount, creditReturned, idempotencyKey }). Same split as refundJoinSql.
 */
function sumRefundsByBooking(rows) {
  const out = new Map();
  for (const row of rows || []) {
    const id = Number(row.bookingId);
    const prev = out.get(id) || { refunded: 0, repricedRefunded: 0 };
    const amount = Number(row.amount) || 0;
    if (isRepricedRefund(row)) prev.repricedRefunded = Math.round((prev.repricedRefunded + amount) * 100) / 100;
    else prev.refunded = Math.round((prev.refunded + amount + (Number(row.creditReturned) || 0)) * 100) / 100;
    out.set(id, prev);
  }
  return out;
}

module.exports = {
  REPRICED_KEY_PREFIXES,
  sumRefundsByBooking,
  isRepricedRefund,
  repricedRefundSql,
  refundJoinSql,
  billGrossSql,
};
