'use strict';

/**
 * Automatic card refunds that failed (Stripe down, a timeout, one of two payments
 * refused...) are retried here instead of only being logged.
 *
 * - enqueue(): one row per failure, first try 1 minute later.
 * - processDue(): claims due rows with a conditional UPDATE (safe with several API
 *   processes), recomputes the overpayment from Stripe (so a refund that went through
 *   in the meantime is never repeated), refunds with a new idempotency key per try.
 * - Backoff 1m, 5m, 15m, 1h, 3h, 6h; after the last try: failed + admin alert. The admin
 *   can retry from the order (retryNow) — or refund by hand with the Refund tool.
 *
 * Models load lazily, so the scheduling maths can be tested without config/config.json.
 */

const models = () => require('../../models');

const BACKOFF_MS = [60e3, 5 * 60e3, 15 * 60e3, 60 * 60e3, 3 * 60 * 60e3, 6 * 60 * 60e3];
const LOCK_MS = 2 * 60e3;
const INTERVAL_MS = Number(process.env.REFUND_RETRY_INTERVAL_MS) || 60e3;
const MAX_ATTEMPTS = BACKOFF_MS.length;

function backoffAfter(attempts) {
  return BACKOFF_MS[Math.min(Math.max(attempts, 1), BACKOFF_MS.length) - 1];
}

function parsePayload(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return {};
  }
}

/** One try's result → what happens to the row (pure). */
function outcomeOf(result, attempts, maxAttempts) {
  if (result && !result.error && !result.partialFailed) {
    return { status: 'succeeded' };
  }
  if (attempts >= maxAttempts) return { status: 'failed' };
  return { status: 'pending', delayMs: backoffAfter(attempts + 1) };
}

async function enqueue({ bookingId, payload = {}, error = null, now = new Date() }) {
  const { refundRetry } = models();
  const { Op } = require('sequelize');
  // One open retry per order: a newer failure replaces the payload of the open one
  // (the retry recomputes the amount anyway).
  const open = await refundRetry.findOne({
    where: { bookingId, status: { [Op.in]: ['pending', 'running'] } },
    order: [['id', 'DESC']],
  });
  if (open) {
    await open.update({ payload: JSON.stringify(payload), lastError: error ? String(error).slice(0, 500) : open.lastError });
    return open;
  }
  return refundRetry.create({
    bookingId,
    kind: 'card_overpayment',
    status: 'pending',
    attempts: 0,
    maxAttempts: MAX_ATTEMPTS,
    nextAttemptAt: new Date(now.getTime() + BACKOFF_MS[0]),
    payload: JSON.stringify(payload),
    lastError: error ? String(error).slice(0, 500) : null,
  });
}

async function alertFailed(row, bookingRow, lastError) {
  try {
    const { sendAdminAlert } = require('../Admin/adminAlertService');
    const order = bookingRow?.orderTrackId || row.bookingId;
    await sendAdminAlert({
      alertType: 'stripe_payment_issue',
      title: 'Automatic refund failed',
      body: `The automatic card refund on order ${order} failed ${row.attempts} times (${lastError || 'unknown error'}). Retry it from the order's Refunds, or refund the customer by hand.`,
      bookingId: row.bookingId,
      data: { type: 'stripe_payment_issue', refundRetryId: String(row.id), bookingId: String(row.bookingId) },
    });
    await row.update({ alertedAt: new Date() });
  } catch (err) {
    console.error(`[refundRetry] alert failed for retry ${row.id}: ${err?.message || err}`);
  }
}

/** Run one claimed row. */
async function runOne(row, now = new Date()) {
  const { booking } = models();
  const attempts = Number(row.attempts) + 1;
  const payload = parsePayload(row.payload);
  const bookingRow = await booking.findByPk(row.bookingId, { attributes: ['id', 'orderTrackId', 'bookingStatusId'] });

  let result;
  if (!bookingRow) {
    result = { error: 'Booking not found' };
  } else {
    try {
      const invoice = require('../Agent/invoiceManagementService');
      const summary = await invoice.getPaymentSummaryForBooking(row.bookingId);
      const baseKey = payload.idempotencyKey || `refund-retry-${row.bookingId}`;
      result = await require('../Agent/onHoldRemovalRefundService').refundCardOverpayment(row.bookingId, {
        ...payload,
        summary,
        idempotencyKey: `${baseKey}-retry${row.id}-${attempts}`,
        queueOnFailure: false,
      });
    } catch (err) {
      result = { error: err?.message || String(err) };
    }
  }

  const outcome = outcomeOf(result, attempts, Number(row.maxAttempts) || MAX_ATTEMPTS);
  const refunded = Number(result?.refunded) || 0;
  await row.update({
    attempts,
    status: outcome.status,
    lockedUntil: null,
    nextAttemptAt: outcome.delayMs ? new Date(now.getTime() + outcome.delayMs) : null,
    lastError: result?.error ? String(result.error).slice(0, 500) : result?.partialFailed ? 'Part of the card refund failed' : null,
    lastResult: JSON.stringify(result || {}).slice(0, 4000),
    refundedAmount: Math.round((Number(row.refundedAmount || 0) + refunded) * 100) / 100,
  });
  if (outcome.status === 'failed' && !row.alertedAt) await alertFailed(row, bookingRow, row.lastError);
  return { id: row.id, ...outcome, result };
}

async function processDue(now = new Date()) {
  const { refundRetry } = models();
  const { Op } = require('sequelize');
  const due = await refundRetry.findAll({
    where: {
      [Op.or]: [
        { status: 'pending', nextAttemptAt: { [Op.lte]: now } },
        // A process died mid-try: pick it up again once the lock has expired.
        { status: 'running', lockedUntil: { [Op.lt]: now } },
      ],
    },
    order: [['nextAttemptAt', 'ASC']],
    limit: 20,
  });
  const done = [];
  for (const row of due) {
    const [claimed] = await refundRetry.update(
      { status: 'running', lockedUntil: new Date(now.getTime() + LOCK_MS) },
      { where: { id: row.id, status: row.status, updatedAt: row.updatedAt } }
    );
    if (!claimed) continue;
    await row.reload();
    try {
      done.push(await runOne(row, now));
    } catch (err) {
      console.error(`[refundRetry] retry ${row.id} crashed: ${err?.message || err}`);
      await row.update({ status: 'pending', lockedUntil: null, nextAttemptAt: new Date(now.getTime() + backoffAfter(Number(row.attempts) + 1)) }).catch(() => {});
    }
  }
  return done;
}

/** Admin: run a failed / waiting retry now (one more try). */
async function retryNow(id, adminUserId = null, bookingId = null) {
  const { refundRetry } = models();
  const row = await refundRetry.findByPk(id);
  // The admin's zone scope is checked on the order in the URL: the row must be that order's.
  if (!row || (bookingId != null && Number(row.bookingId) !== Number(bookingId))) {
    const err = new Error('Refund retry not found');
    err.statusCode = 404;
    throw err;
  }
  if (row.status === 'succeeded' || row.status === 'running') {
    const err = new Error(row.status === 'succeeded' ? 'This refund already went through' : 'This refund is being retried right now');
    err.statusCode = 400;
    throw err;
  }
  await row.update({
    status: 'running',
    lockedUntil: new Date(Date.now() + LOCK_MS),
    maxAttempts: Math.max(Number(row.maxAttempts) || 0, Number(row.attempts) + 1),
    retriedBy: adminUserId,
    alertedAt: null,
  });
  return runOne(row);
}

/** Admin: stop retrying (refunded by hand, or not wanted). */
async function cancel(id, adminUserId = null, bookingId = null) {
  const { refundRetry } = models();
  const row = await refundRetry.findByPk(id);
  // The admin's zone scope is checked on the order in the URL: the row must be that order's.
  if (!row || (bookingId != null && Number(row.bookingId) !== Number(bookingId))) {
    const err = new Error('Refund retry not found');
    err.statusCode = 404;
    throw err;
  }
  if (row.status === 'succeeded') return row;
  await row.update({ status: 'cancelled', nextAttemptAt: null, lockedUntil: null, retriedBy: adminUserId });
  return row;
}

async function listForBooking(bookingId) {
  const { refundRetry } = models();
  const rows = await refundRetry.findAll({ where: { bookingId }, order: [['id', 'DESC']] });
  return rows.map((r) => {
    const p = parsePayload(r.payload);
    return {
      id: r.id,
      status: r.status,
      reason: p.reason || null,
      attempts: r.attempts,
      maxAttempts: r.maxAttempts,
      nextAttemptAt: r.nextAttemptAt,
      lastError: r.lastError,
      refundedAmount: Number(r.refundedAmount) || 0,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  });
}

let timer = null;
let running = false;
function startRefundRetryJob() {
  if (timer) return;
  const run = () => {
    if (running) return;
    running = true;
    processDue()
      .then((done) => {
        if (done.length) console.log('[refundRetry] tick', done.map((d) => `${d.id}:${d.status}`).join(' '));
      })
      .catch((err) => console.error('[refundRetry] job error:', err?.message || err))
      .finally(() => {
        running = false;
      });
  };
  run();
  timer = setInterval(run, INTERVAL_MS);
  console.log(`[refundRetry] scheduled every ${INTERVAL_MS / 1000}s`);
}

module.exports = {
  BACKOFF_MS,
  MAX_ATTEMPTS,
  backoffAfter,
  outcomeOf,
  enqueue,
  processDue,
  runOne,
  retryNow,
  cancel,
  listForBooking,
  startRefundRetryJob,
};
