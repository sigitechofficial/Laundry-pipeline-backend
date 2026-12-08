'use strict';

/**
 * Stripe webhooks: what Stripe tells us after the app's own calls.
 *
 * The app already charges, captures and refunds synchronously (controllers/stripe.js);
 * this never charges or refunds anything. It records every event once and tells the
 * admins (admin alert "Stripe payment issue") when Stripe says something the app
 * would otherwise miss:
 *   - a refund failed or was cancelled after the app saw it as done  → refund row marked failed
 *   - a refund was made in the Stripe dashboard, outside the app
 *   - a card payment failed that no app screen is already showing
 *   - a card hold was cancelled / expired before it was captured
 *   - Stripe shows a payment succeeded while the app still shows it as not paid
 *   - a customer disputed a payment (chargeback), and how the dispute closed
 *
 * Set STRIPE_WEBHOOK_SECRET (the endpoint's signing secret from the Stripe dashboard).
 * Without it the endpoint answers 503 and nothing is processed.
 */

const models = () => require('../../models');

const money = (cents) => (Number(cents) || 0) / 100;
const fmt = (cents, currency) =>
  `${String(currency || '').toUpperCase() === 'GBP' ? '£' : ''}${money(cents).toFixed(2)}${String(currency || '').toUpperCase() === 'GBP' ? '' : ` ${String(currency || '').toUpperCase()}`}`;

/** Our own refunds carry metadata.type (admin_invoice_refund, onhold_removal_refund, ...). */
const isAppRefund = (refund) => Boolean(refund && refund.metadata && refund.metadata.type);

function paymentIntentIdOf(obj) {
  if (!obj) return null;
  if (obj.object === 'payment_intent') return obj.id;
  const pi = obj.payment_intent;
  return typeof pi === 'string' ? pi : pi?.id || null;
}

/**
 * What to do with an event (pure: no database). ctx carries what the database knows:
 *   { refundRow, attempt, bookingRow }
 * Returns { status, alert?: { title, body, priority }, markRefund?: 'failed'|'succeeded' }.
 */
function planForEvent(event, ctx = {}) {
  const obj = event?.data?.object || {};
  const order = ctx.bookingRow?.orderTrackId ? `order ${ctx.bookingRow.orderTrackId}` : 'an order';
  switch (event?.type) {
    case 'refund.failed':
    case 'refund.updated':
    case 'charge.refund.updated': {
      if (obj.status === 'failed' || obj.status === 'canceled') {
        return {
          status: 'alerted',
          markRefund: 'failed',
          alert: {
            title: 'Refund failed',
            body: `${fmt(obj.amount, obj.currency)} refund on ${order} did not go through (${obj.failure_reason || obj.status}). Refund the customer another way and check the order.`,
            priority: 'high',
          },
        };
      }
      if (obj.status === 'succeeded' && ctx.refundRow) return { status: 'processed', markRefund: 'succeeded' };
      return { status: 'ignored' };
    }
    case 'charge.refunded': {
      const outside = (obj.refunds?.data || []).filter((r) => !isAppRefund(r));
      if (!outside.length) return { status: 'ignored' };
      const total = outside.reduce((s, r) => s + (Number(r.amount) || 0), 0);
      return {
        status: 'alerted',
        alert: {
          title: 'Refund made outside the app',
          body: `${fmt(total, obj.currency)} was refunded in Stripe on ${order}, not from the admin panel. Check the order's money and the shop's commission.`,
          priority: 'normal',
        },
      };
    }
    case 'payment_intent.payment_failed': {
      // The invoice auto-charge already alerts its own failures.
      if (ctx.attempt && ctx.attempt.status === 'failed') return { status: 'ignored' };
      const err = obj.last_payment_error || {};
      return {
        status: 'alerted',
        alert: {
          title: 'Card payment failed',
          body: `${fmt(obj.amount, obj.currency)} card payment on ${order} failed${err.decline_code || err.code ? ` (${err.decline_code || err.code})` : ''}${err.message ? `: ${err.message}` : ''}.`,
          priority: 'high',
        },
      };
    }
    case 'payment_intent.canceled': {
      const b = ctx.bookingRow;
      const isHold = b && (obj.id === b.pickupPaymentIntentId || obj.id === b.paymentIntentId);
      if (!isHold) return { status: 'ignored' };
      // Cancelled on purpose (order cancelled) or after capture elsewhere: nothing to say.
      if (obj.cancellation_reason === 'requested_by_customer' || obj.cancellation_reason === 'abandoned') {
        return { status: 'ignored' };
      }
      return {
        status: 'alerted',
        alert: {
          title: 'Card hold cancelled',
          body: `The ${fmt(obj.amount, obj.currency)} card hold on ${order} was cancelled by Stripe (${obj.cancellation_reason || 'no reason'}) before it was captured. The money was not taken: check how this order will be paid.`,
          priority: 'high',
        },
      };
    }
    case 'payment_intent.succeeded': {
      const a = ctx.attempt;
      if (!a || a.status === 'succeeded') return { status: 'ignored' };
      return {
        status: 'alerted',
        alert: {
          title: 'Paid in Stripe, not in the app',
          body: `Stripe shows ${fmt(obj.amount_received || obj.amount, obj.currency)} paid on ${order}, but the app still has this charge as "${a.status}". Check before charging again.`,
          priority: 'high',
        },
      };
    }
    case 'charge.dispute.created':
      return {
        status: 'alerted',
        alert: {
          title: 'Payment disputed',
          body: `The customer disputed ${fmt(obj.amount, obj.currency)} on ${order} (${obj.reason || 'no reason given'}). Answer it in the Stripe dashboard before ${obj.evidence_details?.due_by ? new Date(obj.evidence_details.due_by * 1000).toISOString().slice(0, 10) : 'the due date'}.`,
          priority: 'high',
        },
      };
    case 'charge.dispute.closed':
      return {
        status: 'alerted',
        alert: {
          title: `Dispute ${obj.status === 'won' ? 'won' : obj.status === 'lost' ? 'lost' : 'closed'}`,
          body: `The dispute of ${fmt(obj.amount, obj.currency)} on ${order} is ${obj.status}.`,
          priority: 'normal',
        },
      };
    default:
      return { status: 'ignored' };
  }
}

async function findBooking(obj, paymentIntentId) {
  const { booking, invoicePaymentAttempt } = models();
  const attrs = ['id', 'orderTrackId', 'zoneId', 'bookingStatusId', 'paymentIntentId', 'pickupPaymentIntentId'];
  const metaId = Number(obj?.metadata?.bookingId);
  if (Number.isInteger(metaId) && metaId > 0) {
    const row = await booking.findByPk(metaId, { attributes: attrs });
    if (row) return row;
  }
  if (!paymentIntentId) return null;
  const { Op } = require('sequelize');
  const row = await booking.findOne({
    where: { [Op.or]: [{ paymentIntentId }, { pickupPaymentIntentId: paymentIntentId }] },
    attributes: attrs,
  });
  if (row) return row;
  const attempt = await invoicePaymentAttempt.findOne({ where: { paymentIntentId }, attributes: ['bookingId'] });
  return attempt ? booking.findByPk(attempt.bookingId, { attributes: attrs }) : null;
}

async function findRefundRow(bookingId, refundId) {
  if (!bookingId || !refundId) return null;
  const { bookingRefund } = models();
  const rows = await bookingRefund.findAll({ where: { bookingId } });
  return (
    rows.find((r) => {
      const ids = typeof r.stripeRefundIds === 'string' ? safeJson(r.stripeRefundIds, []) : r.stripeRefundIds || [];
      return Array.isArray(ids) && ids.includes(refundId);
    }) || null
  );
}

function safeJson(raw, fallback) {
  try {
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

async function markRefundRow(row, refundId, outcome) {
  if (!row) return;
  const allocs = typeof row.paymentAllocations === 'string'
    ? safeJson(row.paymentAllocations, [])
    : row.paymentAllocations || [];
  const next = (Array.isArray(allocs) ? allocs : []).map((a) =>
    a.stripeRefundId === refundId ? { ...a, status: outcome } : a
  );
  const update = { paymentAllocations: next };
  if (outcome === 'failed') update.status = 'partial_failed';
  await row.update(update);
}

/**
 * Handle one verified event. Returns { duplicate?, status }.
 * Throws only on database errors (Stripe then retries the event).
 */
async function handleEvent(event) {
  const { stripeWebhookEvent, invoicePaymentAttempt } = models();
  const existing = await stripeWebhookEvent.findOne({ where: { eventId: event.id } });
  if (existing && existing.status !== 'failed') return { duplicate: true, status: existing.status };

  const obj = event.data?.object || {};
  const paymentIntentId = paymentIntentIdOf(obj);
  const bookingRow = await findBooking(obj, paymentIntentId);
  const attempt = paymentIntentId
    ? await invoicePaymentAttempt.findOne({ where: { paymentIntentId }, order: [['id', 'DESC']] })
    : null;
  const refundRow = obj.object === 'refund' ? await findRefundRow(bookingRow?.id, obj.id) : null;

  const plan = planForEvent(event, { bookingRow, attempt, refundRow });
  if (plan.markRefund && refundRow) await markRefundRow(refundRow, obj.id, plan.markRefund);

  const record = {
    eventId: event.id,
    type: String(event.type || '').slice(0, 80),
    livemode: Boolean(event.livemode),
    objectId: obj.id ? String(obj.id).slice(0, 100) : null,
    paymentIntentId,
    bookingId: bookingRow?.id || null,
    status: plan.status,
    note: plan.alert ? `${plan.alert.title}: ${plan.alert.body}`.slice(0, 500) : null,
    payload: JSON.stringify(event).slice(0, 1000000),
  };
  if (existing) await existing.update(record);
  else await stripeWebhookEvent.create(record);

  if (plan.alert) {
    try {
      const { sendAdminAlert } = require('../Admin/adminAlertService');
      await sendAdminAlert({
        alertType: 'stripe_payment_issue',
        title: plan.alert.title,
        body: plan.alert.body,
        bookingId: bookingRow?.id || null,
        zoneId: bookingRow?.zoneId || null,
        data: {
          type: 'stripe_payment_issue',
          stripeEventId: event.id,
          stripeEventType: String(event.type || ''),
          bookingId: bookingRow?.id ? String(bookingRow.id) : '',
        },
      });
    } catch (err) {
      console.error(`[stripeWebhook] admin alert failed for ${event.id}: ${err?.message || err}`);
    }
  }
  return { status: plan.status };
}

/** Express handler: raw body in, signature checked, 2xx once stored. */
async function webhookHandler(req, res) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) {
    console.warn('[stripeWebhook] STRIPE_WEBHOOK_SECRET is not set; event not processed');
    return res.status(503).json({ received: false, error: 'Webhook not configured' });
  }
  let event;
  try {
    const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
    event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], secret);
  } catch (err) {
    console.warn(`[stripeWebhook] bad signature: ${err?.message || err}`);
    return res.status(400).json({ received: false, error: 'Invalid signature' });
  }
  try {
    const result = await handleEvent(event);
    return res.status(200).json({ received: true, ...result });
  } catch (err) {
    console.error(`[stripeWebhook] ${event.id} ${event.type} failed: ${err?.message || err}`);
    try {
      const { stripeWebhookEvent } = models();
      await stripeWebhookEvent.findOrCreate({
        where: { eventId: event.id },
        defaults: { eventId: event.id, type: String(event.type).slice(0, 80), livemode: Boolean(event.livemode), status: 'failed', note: String(err?.message || err).slice(0, 500) },
      });
    } catch (_) {
      /* the retry will try again */
    }
    return res.status(500).json({ received: false });
  }
}

module.exports = { planForEvent, handleEvent, webhookHandler, isAppRefund, paymentIntentIdOf };
