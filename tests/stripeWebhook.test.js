'use strict';

/**
 * Stripe webhook: signature check, event plans and recording, with the models and
 * admin alerts stubbed (no database, no network):
 *   node tests/stripeWebhook.test.js
 */

const assert = require('assert');
const path = require('path');

function stub(rel, exportsObj) {
  const file = require.resolve(path.join(__dirname, '..', rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports: exportsObj };
}

let events;
let refundRows;
let alerts;
let attemptRow;
const bookingRow = { id: 5, orderTrackId: '2231-000005', zoneId: 1, pickupPaymentIntentId: 'pi_hold', paymentIntentId: null };

stub('models', {
  booking: {
    findByPk: async (id) => (Number(id) === 5 ? bookingRow : null),
    findOne: async () => bookingRow,
  },
  invoicePaymentAttempt: { findOne: async () => attemptRow },
  bookingRefund: { findAll: async () => refundRows },
  stripeWebhookEvent: {
    findOne: async ({ where }) => events.find((e) => e.eventId === where.eventId) || null,
    create: async (r) => {
      const row = { ...r };
      row.update = async (u) => Object.assign(row, u);
      events.push(row);
      return row;
    },
    findOrCreate: async ({ defaults }) => [events.push(defaults), true],
  },
});
stub('services/Admin/adminAlertService', {
  sendAdminAlert: async (a) => {
    alerts.push(a);
    return true;
  },
});

const svc = require('../services/stripe/stripeWebhookService');

function reset() {
  events = [];
  refundRows = [];
  alerts = [];
  attemptRow = null;
}

(async () => {
  // --- plans (pure) ---
  const ctx = { bookingRow };
  let p = svc.planForEvent({ type: 'refund.updated', data: { object: { object: 'refund', status: 'failed', amount: 1200, currency: 'gbp', failure_reason: 'expired_or_canceled_card' } } }, ctx);
  assert.strictEqual(p.status, 'alerted');
  assert.strictEqual(p.markRefund, 'failed');
  assert.ok(p.alert.body.includes('£12.00'));
  assert.ok(p.alert.body.includes('2231-000005'));

  p = svc.planForEvent({ type: 'refund.updated', data: { object: { object: 'refund', status: 'pending' } } }, ctx);
  assert.strictEqual(p.status, 'ignored');

  // charge.refunded: our own refunds (metadata.type) are not news; a dashboard refund is.
  p = svc.planForEvent({ type: 'charge.refunded', data: { object: { currency: 'gbp', refunds: { data: [{ amount: 500, metadata: { type: 'onhold_removal_refund' } }] } } } }, ctx);
  assert.strictEqual(p.status, 'ignored');
  p = svc.planForEvent({ type: 'charge.refunded', data: { object: { currency: 'gbp', refunds: { data: [{ amount: 500, metadata: { type: 'admin_invoice_refund' } }, { amount: 300, metadata: {} }] } } } }, ctx);
  assert.strictEqual(p.status, 'alerted');
  assert.ok(p.alert.body.includes('£3.00'), p.alert.body);

  // payment_failed: the invoice auto-charge already alerts its own failures.
  p = svc.planForEvent({ type: 'payment_intent.payment_failed', data: { object: { object: 'payment_intent', id: 'pi_1', amount: 4500, currency: 'gbp', last_payment_error: { decline_code: 'insufficient_funds' } } } }, { bookingRow, attempt: { status: 'failed' } });
  assert.strictEqual(p.status, 'ignored');
  p = svc.planForEvent({ type: 'payment_intent.payment_failed', data: { object: { object: 'payment_intent', id: 'pi_1', amount: 4500, currency: 'gbp', last_payment_error: { decline_code: 'insufficient_funds' } } } }, ctx);
  assert.strictEqual(p.status, 'alerted');
  assert.ok(p.alert.body.includes('insufficient_funds'));

  // canceled: only the order's own hold, and not when the app cancelled it.
  p = svc.planForEvent({ type: 'payment_intent.canceled', data: { object: { object: 'payment_intent', id: 'pi_other', cancellation_reason: 'automatic' } } }, ctx);
  assert.strictEqual(p.status, 'ignored');
  p = svc.planForEvent({ type: 'payment_intent.canceled', data: { object: { object: 'payment_intent', id: 'pi_hold', cancellation_reason: 'requested_by_customer' } } }, ctx);
  assert.strictEqual(p.status, 'ignored');
  p = svc.planForEvent({ type: 'payment_intent.canceled', data: { object: { object: 'payment_intent', id: 'pi_hold', amount: 3000, currency: 'gbp', cancellation_reason: 'automatic' } } }, ctx);
  assert.strictEqual(p.status, 'alerted');

  // succeeded while the app has the attempt as failed.
  p = svc.planForEvent({ type: 'payment_intent.succeeded', data: { object: { object: 'payment_intent', id: 'pi_1', amount_received: 4500, currency: 'gbp' } } }, { bookingRow, attempt: { status: 'failed' } });
  assert.strictEqual(p.status, 'alerted');
  p = svc.planForEvent({ type: 'payment_intent.succeeded', data: { object: { object: 'payment_intent', id: 'pi_1' } } }, { bookingRow, attempt: { status: 'succeeded' } });
  assert.strictEqual(p.status, 'ignored');

  p = svc.planForEvent({ type: 'charge.dispute.created', data: { object: { amount: 4500, currency: 'gbp', reason: 'fraudulent' } } }, ctx);
  assert.strictEqual(p.status, 'alerted');
  p = svc.planForEvent({ type: 'customer.created', data: { object: {} } }, ctx);
  assert.strictEqual(p.status, 'ignored');

  // --- handleEvent: refund row marked failed, alert sent once, duplicates skipped ---
  reset();
  const alloc = { kind: 'pickup_prepaid', stripeRefundId: 're_1', status: 'pending' };
  const refundRow = { bookingId: 5, stripeRefundIds: JSON.stringify(['re_1']), paymentAllocations: JSON.stringify([alloc]), status: 'succeeded' };
  refundRow.update = async (u) => Object.assign(refundRow, u);
  refundRows = [refundRow];
  const ev = {
    id: 'evt_1',
    type: 'refund.failed',
    livemode: false,
    data: { object: { object: 'refund', id: 're_1', status: 'failed', amount: 1200, currency: 'gbp', payment_intent: 'pi_hold', metadata: { bookingId: '5', type: 'onhold_removal_refund' } } },
  };
  let r = await svc.handleEvent(ev);
  assert.strictEqual(r.status, 'alerted');
  assert.strictEqual(refundRow.status, 'partial_failed');
  assert.strictEqual(refundRow.paymentAllocations[0].status, 'failed');
  assert.strictEqual(alerts.length, 1);
  assert.strictEqual(alerts[0].alertType, 'stripe_payment_issue');
  assert.strictEqual(alerts[0].bookingId, 5);
  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0].bookingId, 5);
  r = await svc.handleEvent(ev);
  assert.strictEqual(r.duplicate, true);
  assert.strictEqual(alerts.length, 1);

  // --- webhookHandler: secret, signature ---
  function res() {
    return { code: 0, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  }
  delete process.env.STRIPE_WEBHOOK_SECRET;
  let out = res();
  await svc.webhookHandler({ body: Buffer.from('{}'), headers: {} }, out);
  assert.strictEqual(out.code, 503);

  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_secret';
  process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'sk_test_dummy';
  out = res();
  await svc.webhookHandler({ body: Buffer.from('{"id":"evt_x"}'), headers: { 'stripe-signature': 't=1,v1=bad' } }, out);
  assert.strictEqual(out.code, 400);

  reset();
  const stripe = require('stripe')('sk_test_dummy');
  const payload = JSON.stringify({ id: 'evt_2', object: 'event', type: 'customer.created', livemode: false, data: { object: { id: 'cus_1', object: 'customer' } } });
  const header = stripe.webhooks.generateTestHeaderString({ payload, secret: 'whsec_test_secret' });
  out = res();
  await svc.webhookHandler({ body: Buffer.from(payload), headers: { 'stripe-signature': header } }, out);
  assert.strictEqual(out.code, 200, JSON.stringify(out.body));
  assert.strictEqual(out.body.status, 'ignored');
  assert.strictEqual(events.length, 1);
  assert.strictEqual(alerts.length, 0);

  console.log('stripeWebhook tests passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
