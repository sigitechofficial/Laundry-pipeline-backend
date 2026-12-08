'use strict';

/**
 * Which Stripe account this server uses (admin Runtime checks → Automatic refunds).
 * Read-only: accounts.retrieve() with the server's own secret key; never returns a key.
 * Cached for 10 minutes.
 */

const CACHE_MS = 10 * 60e3;
let cache = null;

function maskEmail(email) {
  const [user, domain] = String(email || '').split('@');
  if (!user || !domain) return null;
  return `${user.slice(0, 2)}${'*'.repeat(Math.max(1, user.length - 2))}@${domain}`;
}

async function getStripeAccountInfo({ fresh = false } = {}) {
  if (!fresh && cache && Date.now() - cache.at < CACHE_MS) return cache.value;
  const key = process.env.STRIPE_SECRET_KEY || '';
  const mode = key.startsWith('sk_live') || key.startsWith('rk_live') ? 'live' : key ? 'test' : null;
  const base = {
    configured: Boolean(key),
    mode,
    webhookConfigured: Boolean(process.env.STRIPE_WEBHOOK_SECRET),
    webhookPath: '/webhooks/stripe',
  };
  if (!key) return base;
  let value;
  try {
    const Stripe = require('stripe');
    const stripe = new Stripe(key, { timeout: 10000, maxNetworkRetries: 0 });
    const a = await stripe.accounts.retrieve();
    value = {
      ...base,
      accountId: a.id,
      businessName: a.business_profile?.name || a.settings?.dashboard?.display_name || null,
      dashboardName: a.settings?.dashboard?.display_name || null,
      country: a.country || null,
      defaultCurrency: a.default_currency ? String(a.default_currency).toUpperCase() : null,
      email: maskEmail(a.email),
      chargesEnabled: Boolean(a.charges_enabled),
      payoutsEnabled: Boolean(a.payouts_enabled),
    };
  } catch (err) {
    value = { ...base, error: err?.message || String(err) };
  }
  cache = { at: Date.now(), value };
  return value;
}

module.exports = { getStripeAccountInfo, maskEmail };
