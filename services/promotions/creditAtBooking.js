'use strict';

/**
 * How much of a card order's booking payment the customer's credit pays (pure rules).
 * See docs/CREDIT_AT_BOOKING.md.
 *
 * The card either pays nothing or at least the smallest amount Stripe accepts: when the rest
 * would be smaller than that, a little less credit is used instead.
 */

const { isPromotionsCheckoutEnabled } = require('./checkoutFlag');

/** Stripe's smallest charge per currency, in minor units (docs.stripe.com/currencies). */
const STRIPE_MINIMUM_MINOR = {
  GBP: 30, EUR: 50, USD: 50, CAD: 50, AUD: 50, NZD: 50, CHF: 50, SGD: 50, BRL: 50, INR: 50,
  AED: 200, MYR: 200, PLN: 200, RON: 200, BGN: 100, DKK: 250, NOK: 300, SEK: 300, HKD: 400,
  MXN: 1000, THB: 1000, CZK: 1500, HUF: 17500,
};
/** A currency not listed: safe for the common ones, and Stripe still has the last word. */
const DEFAULT_MINIMUM_MINOR = 100;

const stripeMinimumMinor = (currency) =>
  STRIPE_MINIMUM_MINOR[String(currency || '').toUpperCase()] ?? DEFAULT_MINIMUM_MINOR;

/** Credit (minor units) to use on a booking payment of `prepaidMinor`. */
function creditForPrepaidMinor(prepaidMinor, availableMinor, currency) {
  const prepaid = Math.max(0, Math.round(Number(prepaidMinor) || 0));
  const available = Math.max(0, Math.round(Number(availableMinor) || 0));
  const credit = Math.min(prepaid, available);
  const onCard = prepaid - credit;
  const minimum = stripeMinimumMinor(currency);
  if (onCard > 0 && onCard < minimum) return Math.max(0, prepaid - minimum);
  return credit;
}

/**
 * On where Promotions run (credit is spent nowhere else), unless switched off with
 * CREDIT_AT_BOOKING_ENABLED=false: new bookings then hold the full amount on the card again
 * and credit comes off the invoice only. Bookings that already used credit keep it.
 */
function isCreditAtBookingEnabled(zoneId, env = process.env) {
  if (String(env.CREDIT_AT_BOOKING_ENABLED || '').trim().toLowerCase() === 'false') return false;
  return isPromotionsCheckoutEnabled(zoneId, env);
}

module.exports = { creditForPrepaidMinor, isCreditAtBookingEnabled, stripeMinimumMinor };
