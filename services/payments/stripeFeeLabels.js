'use strict';

const LABELS = {
  pickup: 'Paid at pickup',
  booking_auth_hold: 'Paid at booking',
  delivery_balance: 'Balance payment',
  cancellation_fee: 'Cancellation fee',
  reschedule_fee: 'Reschedule fee',
  no_show_fee: 'No-show fee',
  storage_fee: 'Storage fee',
  extra_tip: 'Extra tip',
};

/** Plain name of a stripe_fees row. */
function labelOf(row) {
  if (/refund/.test(row.type)) return 'Refund';
  if (row.type === 'adjustment') return 'Dispute or adjustment';
  return LABELS[row.chargeType] || 'Card payment';
}

module.exports = { labelOf };
