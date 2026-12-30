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
 * `platformRefunded` = the part of `refunded` that neither the shop's share nor the platform's
 * commission gave back (their stored amounts are already lowered): it came out of the service
 * fee, then out of the kept minimum. See serviceFeeKeptSql / minimumStillKeptSql.
 */
function refundJoinSql(table = 'booking_refunds') {
  const repriced = repricedRefundSql();
  return `
    LEFT JOIN (
      SELECT bookingId,
        SUM(CASE WHEN ${repriced} THEN 0 ELSE amount + COALESCE(creditReturned, 0) END) AS refunded,
        SUM(CASE WHEN ${repriced} THEN 0 ELSE GREATEST(0, amount + COALESCE(creditReturned, 0)
          - COALESCE(commissionClawback, 0) - COALESCE(platformShareClawback, 0) - COALESCE(extraTipClawback, 0)) END) AS platformRefunded,
        SUM(CASE WHEN ${repriced} THEN amount ELSE 0 END) AS repricedRefunded
      FROM \`${table}\`
      WHERE status IN ('succeeded', 'partial_failed')
        AND deletedAt IS NULL
      GROUP BY bookingId
    ) rf ON rf.bookingId = b.id
`;
}

/** Service fee the platform still has after refunds (aliases bd, rf). */
function serviceFeeKeptSql() {
  return `GREATEST(0, COALESCE(bd.serviceCharge, 0) - COALESCE(rf.platformRefunded, 0))`;
}

/** Kept minimum the platform still has: a refund takes it after the service fee. */
function minimumStillKeptSql(keptMinimum) {
  return `GREATEST(0, ${keptMinimum} - GREATEST(0, COALESCE(rf.platformRefunded, 0) - COALESCE(bd.serviceCharge, 0)))`;
}

/** What one refund took from whom (a booking_refunds row; repriced ones took nothing). */
function refundSplit(row) {
  const cents = (n) => Math.round((Number(n) || 0) * 100);
  if (isRepricedRefund(row)) return { shop: 0, commission: 0, platform: 0 };
  const shop = cents(row.commissionClawback) + cents(row.extraTipClawback);
  const commission = cents(row.platformShareClawback);
  const rest = Math.max(0, cents(row.amount) + cents(row.creditReturned) - shop - commission);
  return { shop: shop / 100, commission: commission / 100, platform: rest / 100 };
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
 * Per booking: { refunded, repricedRefunded, platformRefunded } from booking_refunds rows
 * (attributes: REFUND_ATTRIBUTES). Same split as refundJoinSql.
 */
function sumRefundsByBooking(rows) {
  const out = new Map();
  for (const row of rows || []) {
    const id = Number(row.bookingId);
    const prev = out.get(id) || { refunded: 0, repricedRefunded: 0, platformRefunded: 0 };
    const amount = Number(row.amount) || 0;
    if (isRepricedRefund(row)) prev.repricedRefunded = Math.round((prev.repricedRefunded + amount) * 100) / 100;
    else prev.refunded = Math.round((prev.refunded + amount + (Number(row.creditReturned) || 0)) * 100) / 100;
    prev.platformRefunded = Math.round((prev.platformRefunded + refundSplit(row).platform) * 100) / 100;
    out.set(id, prev);
  }
  return out;
}

/** Columns sumRefundsByBooking / refundSplit need. */
const REFUND_ATTRIBUTES = [
  'bookingId', 'amount', 'creditReturned', 'idempotencyKey',
  'commissionClawback', 'platformShareClawback', 'extraTipClawback',
];

module.exports = {
  REFUND_ATTRIBUTES,
  refundSplit,
  serviceFeeKeptSql,
  minimumStillKeptSql,
  REPRICED_KEY_PREFIXES,
  sumRefundsByBooking,
  isRepricedRefund,
  repricedRefundSql,
  refundJoinSql,
  billGrossSql,
};
