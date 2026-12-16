# Credit at booking

A card order takes its minimum + service fee + tip when it is booked. Before this, customer credit was only used
on what was left to pay after that, so on a minimum order (laundry £30, paid £30 at booking) nothing was left and
the credit was never used. Now **credit pays first at booking and the card pays only the rest**.

## Rules

- Card orders only. Cash orders pay nothing at booking: credit comes off their final bill, as before.
- Credit is a way to pay, not a discount: order total, offers, commission and shop earnings do not change.
- The card pays £0 or at least Stripe's smallest charge (£0.30). When the rest would be smaller, a little less
  credit is used.
- `paidAtBooking.totalPaid` stays the full amount. `creditUsed` and `cardPaid` split it.
- Nothing on the card: the card is still saved (a final bill above the minimum is charged to it).
- Credit left after booking still comes off the rest of the final bill.
- Recurring orders split each cycle again with the credit there is at that time.

## When money goes back

| Case | Card | Credit |
| --- | --- | --- |
| Cancel, no fee | hold released or refunded | all credit back |
| Cancel or missed pickup with a fee | the fee comes off the card part first | a rest of the fee comes off the credit |
| Full refund by admin | refunded | all credit back |
| Partial refund | refunded | stays used |
| Order paid only with credit, full refund | nothing | all credit back (refund of £0, channel `credit`) |

Credit goes back with the expiry date it had.

## Where

- Rules: `services/promotions/creditAtBooking.js`. Ledger: `customerCreditService.js`
  (`holdPrepaidForBooking`, `settlePrepaidOnCancel`, `returnableOnBooking`).
- Ledger rows: `customer_credit_entries.purpose` = `PREPAID` (booking) or `INVOICE` (final bill).
  Booking: `billingDetails.creditAtBooking`. Refund: `booking_refunds.creditReturned`.
- Before booking the apps ask `GET /customer/credit/booking-quote?zoneId&tipAmount`. The booking works it out
  again, and its answer carries `bookingPayment { total, creditUsed, onCard }`.

## Switch off

`CREDIT_AT_BOOKING_ENABLED=false` and a restart: new bookings hold the full amount on the card again. Bookings that
already used credit keep it, and refunds and cancellations still return it.

## Test

`npm run test:credit-at-booking` against a local server (`PROMO_TEST_BASE_URL`) with a Stripe test key.
