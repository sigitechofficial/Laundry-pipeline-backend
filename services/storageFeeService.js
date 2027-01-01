'use strict';

/**
 * Storage fee: after a missed delivery (status 15 Delivery Failed) the customer's items wait at
 * the shop. The first `freeDays` are free, then `dailyFee` per started day, never more than
 * `maxFee` in total. The clock runs from each delivery failure until the items leave the shop
 * again (out for delivery / delivered / completed) or the order is closed. A delivery that failed
 * because of the driver or the shop never starts the clock.
 *
 * Rules: `storage_fee_policies` per zone (zoneId NULL = every zone without its own row), copied
 * onto the booking at booking time (`policySnapshot.storage`). Orders booked before a storage
 * policy existed never pay a storage fee.
 *
 * Money: the fee is this order's own bill line ("Storage fee"), outside the order total and the
 * commission, added to `amountDueNow` while the bill is unpaid, so it is collected with the
 * order (cash or card) through the usual paths. If the order was already paid by card, the fee
 * is charged to the saved card when the items leave the shop; if that fails (or the order was
 * closed) it becomes an unpaid fee added to the customer's next order. Every collected storage
 * fee is credited to the order's shop (minus the platform share setting) in the fees ledger
 * (services/outstandingFeeService.js), with the same records as the other customer fees.
 */

const { Op } = require('sequelize');
const moment = require('moment-timezone');
const db = require('../models');

const DAY_MS = 24 * 60 * 60 * 1000;
const DELIVERY_FAILED = 15;
/** Items left the shop or the order is closed: a storage period ends. */
const RELEASE_STATUS_IDS = [13, 14, 16, 17, 19, 21];
const CLOSED_STATUS_IDS = [19, 21];
const LIMITS = Object.freeze({
  freeDays: [0, 60],
  dailyFee: [0, 100],
  maxFee: [0, 1000],
  reminderDaysBefore: [0, 14],
  unclaimedAlertDays: [1, 365],
});
const DEFAULTS = Object.freeze({ isActive: true, freeDays: 7, dailyFee: 1, maxFee: 20, reminderDaysBefore: 2, unclaimedAlertDays: 30 });

const round = (n) => Math.round((Number(n) || 0) * 100) / 100;
const plain = (row) => (row && typeof row.get === 'function' ? row.get({ plain: true }) : row);

function isMissing(err) {
  const code = err?.original?.code || err?.parent?.code || err?.code;
  return code === 'ER_NO_SUCH_TABLE' || code === 'ER_BAD_FIELD_ERROR'
    || /doesn't exist|no such table|unknown column/i.test(String(err?.message || ''));
}

async function guarded(label, fn, fallback) {
  try {
    return await fn();
  } catch (err) {
    if (isMissing(err)) {
      console.warn(`[storageFee] ${label}: tables not created yet — skipped`);
      return fallback;
    }
    throw err;
  }
}

function fees() {
  return require('./outstandingFeeService');
}

// ── Policies ────────────────────────────────────────────────────────────────

function rulesOf(row) {
  const p = plain(row);
  if (!p) return null;
  return {
    id: p.id,
    zoneId: p.zoneId ?? null,
    isActive: !!p.isActive,
    freeDays: Number(p.freeDays),
    dailyFee: round(p.dailyFee),
    maxFee: round(p.maxFee),
    reminderDaysBefore: Number(p.reminderDaysBefore),
    unclaimedAlertDays: Number(p.unclaimedAlertDays),
  };
}

/** The storage rules in force for a zone now (its own row, else the default row), or null. */
async function getActivePolicy(zoneId) {
  return guarded('policy', async () => {
    const rows = await db.storageFeePolicy.findAll({
      where: { [Op.or]: [{ zoneId: zoneId != null ? Number(zoneId) : -1 }, { zoneId: null }] },
    });
    const own = rows.find((r) => r.zoneId != null);
    const chosen = own || rows.find((r) => r.zoneId == null);
    const rules = rulesOf(chosen);
    return rules && rules.isActive ? rules : null;
  }, null);
}

/** Copy for `policySnapshot.storage` (null = no storage fee for this order). */
async function snapshotForZone(zoneId) {
  try {
    const rules = await getActivePolicy(zoneId);
    if (!rules) return null;
    const { zoneId: _z, ...copy } = rules;
    return copy;
  } catch (err) {
    console.warn('[storageFee] snapshot skipped:', err?.message || err);
    return null;
  }
}

function validatePolicyInput(input = {}) {
  const { ValidationError } = require('../middlewares/universalErrorHandler');
  const out = {};
  for (const [key, [min, max]] of Object.entries(LIMITS)) {
    const raw = input[key] ?? DEFAULTS[key];
    const n = Number(raw);
    const isInt = ['freeDays', 'reminderDaysBefore', 'unclaimedAlertDays'].includes(key);
    if (!Number.isFinite(n) || n < min || n > max || (isInt && !Number.isInteger(n))) {
      throw new ValidationError(`${key} must be ${isInt ? 'a whole number' : 'a number'} from ${min} to ${max}`);
    }
    out[key] = isInt ? n : round(n);
  }
  if (out.maxFee > 0 && out.maxFee < out.dailyFee) {
    throw new ValidationError('maxFee must be 0 (no limit) or at least the daily fee');
  }
  out.isActive = input.isActive === undefined ? true : !!input.isActive;
  return out;
}

/** Admin: every policy row with its zone name. */
async function listPolicies() {
  return guarded('list', async () => {
    const rows = await db.storageFeePolicy.findAll({ order: [['zoneId', 'ASC']], raw: true });
    const zones = await db.zone.findAll({ attributes: ['id', 'name'], raw: true });
    const zoneName = new Map(zones.map((z) => [Number(z.id), z.name]));
    return {
      installed: true,
      defaults: DEFAULTS,
      limits: LIMITS,
      policies: rows.map((r) => ({ ...rulesOf(r), zoneName: r.zoneId == null ? 'All zones (default)' : zoneName.get(Number(r.zoneId)) || `Zone #${r.zoneId}`, updatedAt: r.updatedAt })),
      zones: zones.map((z) => ({ id: z.id, name: z.name })),
    };
  }, { installed: false, defaults: DEFAULTS, limits: LIMITS, policies: [], zones: [] });
}

/** Admin: create or replace the policy of one zone (zoneId null = default for all zones). */
async function upsertPolicy({ zoneId = null, adminId = null, ...input }) {
  const rules = validatePolicyInput(input);
  const zid = zoneId === null || zoneId === undefined || zoneId === '' ? null : Number(zoneId);
  if (zid !== null) {
    const zone = await db.zone.findByPk(zid, { attributes: ['id'] });
    if (!zone) {
      const { NotFoundError } = require('../middlewares/universalErrorHandler');
      throw new NotFoundError('Zone not found');
    }
  }
  const existing = await db.storageFeePolicy.findOne({ where: { zoneId: zid } });
  const row = existing
    ? await existing.update({ ...rules, updatedBy: adminId })
    : await db.storageFeePolicy.create({ zoneId: zid, ...rules, updatedBy: adminId });
  return rulesOf(row);
}

/** Admin: remove a zone's own policy (the zone then follows the default row). */
async function deletePolicy(id) {
  const row = await db.storageFeePolicy.findByPk(Number(id));
  if (!row) return false;
  await row.destroy();
  return true;
}

// ── Accrual ─────────────────────────────────────────────────────────────────

function snapshotStorage(bookingRow) {
  const snap = bookingRow?.policySnapshot;
  const parsed = typeof snap === 'string' ? (() => { try { return JSON.parse(snap); } catch { return null; } })() : snap;
  const s = parsed?.storage;
  return s && s.isActive !== false ? s : null;
}

/** Customer-facing one-liner of the rules, e.g. "Free storage for 7 days after a missed delivery, then £1.00 a day (at most £20.00)." */
function describePolicy(rules, symbol = '') {
  if (!rules) return null;
  const money = (n) => `${symbol}${round(n).toFixed(2)}`;
  const cap = round(rules.maxFee) > 0 ? ` (at most ${money(rules.maxFee)})` : '';
  return `Free storage for ${rules.freeDays} day${rules.freeDays === 1 ? '' : 's'} after a missed delivery, then ${money(rules.dailyFee)} a day${cap}.`;
}

/**
 * Pure: storage time and fee from the order's status history.
 * @param {Array<{statusId:number, at:Date}>} history oldest first
 */
function computeFromHistory(history, rules, { now = new Date(), currentStatusId = null } = {}) {
  const periods = [];
  let open = null;
  for (const h of history) {
    if (Number(h.statusId) === DELIVERY_FAILED) {
      if (!open) open = h.at;
    } else if (open && RELEASE_STATUS_IDS.includes(Number(h.statusId))) {
      periods.push({ start: open, end: h.at });
      open = null;
    }
  }
  // Still in storage only while the order is not out / delivered / closed.
  const accruing = !!open && !RELEASE_STATUS_IDS.includes(Number(currentStatusId));
  const endedMs = periods.reduce((s, p) => s + Math.max(0, p.end - p.start), 0);
  const current = accruing ? { start: open, end: now } : null;
  const totalMs = endedMs + (current ? Math.max(0, current.end - current.start) : 0);
  const freeMs = Number(rules.freeDays) * DAY_MS;
  const chargeableDays = totalMs > freeMs ? Math.ceil((totalMs - freeMs) / DAY_MS) : 0;
  const uncapped = chargeableDays * Number(rules.dailyFee);
  const amount = round(Number(rules.maxFee) > 0 ? Math.min(uncapped, Number(rules.maxFee)) : uncapped);
  // When the free days run out in the current stay (earlier stays use up free days first).
  const feeStartsAt = current ? new Date(current.start.getTime() + Math.max(0, freeMs - endedMs)) : null;
  const first = periods[0]?.start || current?.start || null;
  return {
    storedSince: first,
    currentPeriodStart: current ? current.start : null,
    daysStored: Math.floor(totalMs / DAY_MS),
    chargeableDays,
    amount,
    capped: Number(rules.maxFee) > 0 && uncapped >= Number(rules.maxFee),
    accruing,
    feeStartsAt,
  };
}

async function loadHistory(bookingRow) {
  const { resolveBookingOperationalTimeZone } = require('../utils/countryTimeZone');
  let tz = 'Europe/London';
  try {
    tz = await resolveBookingOperationalTimeZone(bookingRow);
  } catch (_) { /* keep London */ }
  const rows = await db.bookingHistory.findAll({
    where: { bookingId: bookingRow.id },
    attributes: ['id', 'bookingStatusId', 'date', 'time', 'createdAt'],
    order: [['id', 'ASC']],
    raw: true,
  });
  return rows
    .map((r) => {
      const local = r.date && r.time ? moment.tz(`${String(r.date).slice(0, 10)} ${r.time}`, 'YYYY-MM-DD HH:mm:ss', tz) : null;
      return { statusId: Number(r.bookingStatusId), at: local && local.isValid() ? local.toDate() : new Date(r.createdAt), id: r.id };
    })
    .sort((a, b) => a.at - b.at || a.id - b.id);
}

const BOOKING_ATTRS = ['id', 'customerId', 'zoneId', 'orderTrackId', 'bookingStatusId', 'laundryShopId', 'paymentType',
  'paymentMethodId', 'policySnapshot', 'operationalTimeZone'];

/** A failed attempt's history row is written in the same request; the clock has minutes only. */
const SAME_FAILURE_MS = 10 * 60 * 1000;

/** The history without delivery failures that were not the customer's fault (pure). */
function withoutOurFailures(history, attempts) {
  const { isCustomersMiss } = require('../utils/missedPickupFee');
  const failed = (attempts || []).filter((a) => a.status === 'failed' && a.failedAt);
  return history.filter((h) => {
    if (Number(h.statusId) !== DELIVERY_FAILED) return true;
    const gap = (a) => Math.abs(new Date(a.failedAt) - h.at);
    const attempt = failed.slice().sort((a, b) => gap(a) - gap(b))[0];
    return !attempt || gap(attempt) > SAME_FAILURE_MS || isCustomersMiss(attempt, 'delivery');
  });
}

/** Storage fee of one booking now, or null when it has no storage rules or never failed delivery. */
async function computeForBooking(bookingOrId, { now = new Date() } = {}) {
  const b = typeof bookingOrId === 'object' && bookingOrId?.policySnapshot !== undefined
    ? plain(bookingOrId)
    : await db.booking.findByPk(Number(bookingOrId?.id || bookingOrId), { attributes: BOOKING_ATTRS, raw: true });
  if (!b) return null;
  const rules = snapshotStorage(b);
  if (!rules) return null;
  const attempts = await db.bookingAttempt.findAll({
    where: { bookingId: b.id, attemptType: 'delivery', status: 'failed' },
    attributes: ['attemptType', 'status', 'failedAt', 'feeWaived', 'feeWaiveReason', 'failureChargesFee'],
    raw: true,
  });
  const history = withoutOurFailures(await loadHistory(b), attempts);
  if (!history.some((h) => h.statusId === DELIVERY_FAILED)) return null;
  return { booking: b, rules, ...computeFromHistory(history, rules, { now, currentStatusId: b.bookingStatusId }) };
}

/** Storage fees already recorded for a booking (any status) — so nothing is charged twice. */
async function recordedFor(bookingId) {
  const F = fees();
  return guarded('recorded', () => db.customerOutstandingFee.findAll({
    where: { feeType: F.FEE_TYPES.STORAGE, sourceBookingId: bookingId },
    order: [['id', 'ASC']],
    raw: true,
  }), []);
}

function nextSourceRefId(bookingId, recorded) {
  // One ledger row per recorded part: bookingId * 100 + n (unique with feeType 'storage').
  return Number(bookingId) * 100 + recorded.length;
}

function detailText(info) {
  return `${info.chargeableDays} day${info.chargeableDays === 1 ? '' : 's'} after the ${info.rules.freeDays} free day${info.rules.freeDays === 1 ? '' : 's'}`;
}

// ── Bill ────────────────────────────────────────────────────────────────────

/**
 * Adds `ps.storageFee` and, while the bill is unpaid, puts the part not yet recorded on it
 * (amountDueNow). Called from outstandingFeeService.applyToPaymentSummary (every summary).
 * states: free_period | on_bill | charge_card_when_released | paid | unpaid_moved | waived
 */
async function applyToPaymentSummary(ps, b, { closed = false } = {}) {
  try {
    if (!(await fees().isEnabled())) return ps; // customer fees ledger switched off
    const info = await computeForBooking(b.id);
    if (!info) return ps;
    const recorded = await recordedFor(b.id);
    const sumOf = (list) => round(list.reduce((s, f) => s + Number(f.amount || 0), 0));
    const paidHere = recorded.filter((f) => f.status === 'collected' && Number(f.collectedBookingId) === Number(b.id));
    const movedOn = recorded.filter((f) => f.status === 'open' || (f.status === 'collected' && Number(f.collectedBookingId) !== Number(b.id)));
    const waived = recorded.filter((f) => f.status === 'waived');
    const due = round(Math.max(0, info.amount - sumOf(recorded)));
    const paidBase = ps.paymentState === 'fully_paid';
    const isCard = String(info.booking.paymentType || 'card').toLowerCase() !== 'cash';

    let state = 'free_period';
    let onBill = 0;
    if (due > 0 && !closed) {
      if (!paidBase) {
        state = 'on_bill';
        onBill = due;
      } else {
        state = isCard ? 'charge_card_when_released' : 'unpaid_moved';
      }
    } else if (paidHere.length) state = 'paid';
    else if (movedOn.length) state = 'unpaid_moved';
    else if (waived.length) state = 'waived';
    else if (info.amount > 0 && closed) state = 'unpaid_moved';

    const symbol = ps.currencySymbol || (ps.currency ? `${ps.currency} ` : '');
    ps.storageFee = {
      state,
      currency: ps.currency,
      freeDays: info.rules.freeDays,
      dailyFee: info.rules.dailyFee,
      maxFee: info.rules.maxFee,
      policyText: describePolicy(info.rules, symbol),
      storedSince: info.storedSince,
      daysStored: info.daysStored,
      chargeableDays: info.chargeableDays,
      accruing: info.accruing,
      capped: info.capped,
      feeStartsAt: info.feeStartsAt,
      totalSoFar: info.amount,
      onThisBill: onBill,
      paidWithThisOrder: sumOf(paidHere),
      movedToNextOrder: sumOf(movedOn),
      waived: sumOf(waived),
    };
    if (onBill > 0) {
      ps.amountDueNow = round((ps.amountDueNow || 0) + onBill);
    }
    if (paidHere.length && ps.paidLater) {
      ps.paidLater = { ...ps.paidLater, totalPaid: round((ps.paidLater.totalPaid || 0) + sumOf(paidHere)) };
    }
  } catch (err) {
    console.warn(`[storageFee] booking ${b?.id}: summary not adjusted`, err?.message || err);
  }
  return ps;
}

/**
 * The order was just paid (cash collected / card charged) for an amount that included its
 * storage fee: record it as collected and credit the shop. Never throws.
 */
async function settleOnPayment(bookingId, { via } = {}) {
  try {
    const info = await computeForBooking(bookingId);
    if (!info) return null;
    const recorded = await recordedFor(bookingId);
    const due = round(info.amount - recorded.reduce((s, f) => s + Number(f.amount || 0), 0));
    if (due <= 0) return null;
    return await fees().recordChargedFee({
      feeType: fees().FEE_TYPES.STORAGE,
      sourceRefId: nextSourceRefId(bookingId, recorded),
      bookingId,
      amount: due,
      detail: detailText(info),
      via: via === 'cash' ? 'cash' : 'card',
    });
  } catch (err) {
    console.error(`[storageFee] settle for booking ${bookingId} failed:`, err?.message || err);
    return null;
  }
}

// ── Job: reminders, card charge on release, unpaid → next order ───────────────

async function notifyOnce(bookingId, kind, periodStartedAt, send) {
  try {
    const [, created] = await db.storageFeeNotice.findOrCreate({
      where: { bookingId, kind, periodStartedAt },
      defaults: { bookingId, kind, periodStartedAt },
    });
    if (!created) return false;
    await send();
    return true;
  } catch (err) {
    if (!isMissing(err)) console.warn(`[storageFee] notice ${kind} booking=${bookingId}:`, err?.message || err);
    return false;
  }
}

function fmtDay(d) {
  try {
    return new Date(d).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Europe/London' });
  } catch (_) {
    return '';
  }
}

async function symbolFor(zoneId) {
  try {
    const { zoneCurrency } = require('../utils/zoneCurrency');
    const z = await zoneCurrency(zoneId);
    return z?.currencySymbol || (z?.currencyCode ? `${z.currencyCode} ` : '');
  } catch (_) {
    return '';
  }
}

async function remind(info, deps) {
  const b = info.booking;
  const now = deps.now();
  const sym = await symbolFor(b.zoneId);
  const money = (n) => `${sym}${round(n).toFixed(2)}`;
  const label = b.orderTrackId || b.id;
  const send = deps.sendNotification || require('../utils/notification').sendNotification;
  const data = { bookingId: String(b.id), type: 'STORAGE_FEE' };
  const period = info.currentPeriodStart;
  let sent = 0;

  const days = Number(info.rules.reminderDaysBefore || 0);
  if (info.feeStartsAt && days > 0 && now < info.feeStartsAt && now >= new Date(info.feeStartsAt.getTime() - days * DAY_MS)) {
    if (await notifyOnce(b.id, 'fee_soon', period, () => send(b.customerId, 'Your items are waiting for you',
      `Order #${label}: free storage ends ${fmtDay(info.feeStartsAt)}. After that a storage fee of ${money(info.rules.dailyFee)} a day applies${info.rules.maxFee > 0 ? ` (at most ${money(info.rules.maxFee)})` : ''}. Book a delivery slot in the app.`, data))) sent++;
  }
  if (info.feeStartsAt && now >= info.feeStartsAt) {
    if (await notifyOnce(b.id, 'fee_started', period, () => send(b.customerId, 'Storage fee has started',
      `Order #${label}: your free storage has ended, so a storage fee of ${money(info.rules.dailyFee)} a day now applies${info.rules.maxFee > 0 ? ` (at most ${money(info.rules.maxFee)})` : ''}. Book a delivery slot in the app to stop it.`, data))) sent++;
  }
  if (info.daysStored >= Number(info.rules.unclaimedAlertDays || 30)) {
    if (await notifyOnce(b.id, 'unclaimed', period, async () => {
      const { sendNotificationToAdmin } = require('./Agent/notificationService');
      await (deps.sendNotificationToAdmin || sendNotificationToAdmin)(
        'Items not collected',
        `Order #${label}: the customer's items have been at the shop for ${info.daysStored} days after a missed delivery (storage fee so far ${money(info.amount)}). Please contact the customer and decide what to do.`,
        { bookingId: Number(b.id), zoneId: b.zoneId != null ? Number(b.zoneId) : null, type: 'storage_unclaimed', alertType: 'storage_unclaimed' }
      );
    })) sent++;
  }
  return sent;
}

/** After the items left (or the order closed): take a storage fee that was not on the paid bill. */
async function finalizeReleased(info, deps) {
  const b = info.booking;
  const recorded = await recordedFor(b.id);
  const due = round(info.amount - recorded.reduce((s, f) => s + Number(f.amount || 0), 0));
  if (due <= 0) return null;
  const F = fees();
  const sourceRefId = nextSourceRefId(b.id, recorded);
  const detail = detailText(info);
  const closed = CLOSED_STATUS_IDS.includes(Number(b.bookingStatusId))
    || !!(await db.cancelBooking.findOne({ where: { bookingId: b.id }, attributes: ['id'], raw: true }));

  if (!closed) {
    const invoiceSvc = deps.invoiceService || require('./Agent/invoiceManagementService');
    const ps = await invoiceSvc.getPaymentSummaryForBooking(b.id);
    // Still unpaid: the fee is on the bill and is collected with it.
    if (ps?.storageFee?.state === 'on_bill') return { waiting: true };
    if (ps?.storageFee?.state === 'charge_card_when_released') {
      const charged = await chargeCard(b, due, sourceRefId, deps);
      if (charged.ok) {
        return F.recordChargedFee({ feeType: F.FEE_TYPES.STORAGE, sourceRefId, bookingId: b.id, amount: due, detail, paymentIntentId: charged.paymentIntentId });
      }
      console.warn(`[storageFee] card charge for booking ${b.id} not taken: ${charged.error}`);
    }
  }
  // Closed order, cash order already paid, or card not charged: added to the next order.
  return F.recordUnpaidFee({ feeType: F.FEE_TYPES.STORAGE, sourceRefId, bookingId: b.id, amount: due, detail });
}

async function chargeCard(b, amount, sourceRefId, deps) {
  try {
    if (String(b.paymentType || 'card').toLowerCase() === 'cash') return { ok: false, error: 'cash order' };
    const customer = await db.users.findByPk(b.customerId, {
      attributes: ['id', 'firstName', 'lastName', 'email', 'stripeCustomerId', 'defaultPaymentMethodId'],
      raw: true,
    });
    const pm = b.paymentMethodId || customer?.defaultPaymentMethodId;
    if (!pm || !customer?.stripeCustomerId) return { ok: false, error: 'no saved card' };
    const { zoneCurrencyCode } = require('../utils/zoneCurrency');
    const { buildStripeChargePresentation } = require('../utils/stripePaymentMetadata');
    const currency = await zoneCurrencyCode(b.zoneId);
    const presentation = buildStripeChargePresentation({
      chargeType: 'storage_fee',
      bookingId: b.id,
      orderTrackId: b.orderTrackId,
      amount,
      currency,
      paymentType: b.paymentType || 'card',
      customer,
      agent: {},
      zoneId: b.zoneId,
      laundryShopId: b.laundryShopId,
      extra: { storageFeePart: String(sourceRefId) },
    });
    const charge = deps.chargeOffSession || require('../controllers/stripe').chargeOffSession;
    const intent = await charge(amount, customer.stripeCustomerId, pm, `storage-fee-${b.id}-${sourceRefId}`, presentation);
    if (intent && intent.status && intent.status !== 'succeeded') return { ok: false, error: `payment ${intent.status}` };
    return { ok: true, paymentIntentId: intent?.id || null };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

/** One pass of the storage job. Returns counts (for logs and tests). */
async function runStorageJob(deps = {}) {
  const d = { now: () => new Date(), ...deps };
  const out = { checked: 0, reminders: 0, finalized: 0 };
  if (!(await fees().isEnabled())) return out;
  const since = new Date(d.now().getTime() - 120 * DAY_MS);
  const failed = await guarded('job', () => db.bookingHistory.findAll({
    where: { bookingStatusId: DELIVERY_FAILED, createdAt: { [Op.gte]: since } },
    attributes: ['bookingId'],
    group: ['bookingId'],
    raw: true,
  }), []);
  for (const { bookingId } of failed) {
    try {
      const info = await computeForBooking(bookingId, { now: d.now() });
      if (!info) continue;
      out.checked++;
      if (info.accruing) {
        out.reminders += await remind(info, d);
      } else if (info.amount > 0) {
        const r = await finalizeReleased(info, d);
        if (r && !r.waiting) out.finalized++;
      }
    } catch (err) {
      console.warn(`[storageFee] booking=${bookingId}:`, err?.message || err);
    }
  }
  return out;
}

const JOB_INTERVAL_MS = Number(process.env.STORAGE_FEE_JOB_INTERVAL_MS) > 0 ? Number(process.env.STORAGE_FEE_JOB_INTERVAL_MS) : 15 * 60 * 1000;
let timer = null;
function startStorageFeeJob() {
  if (timer) return;
  const tick = async () => {
    try {
      const r = await runStorageJob();
      if (r.reminders || r.finalized) console.log(`[storageFee] reminders=${r.reminders} finalized=${r.finalized}`);
    } catch (err) {
      console.error('[storageFee] job error:', err?.message || err);
    } finally {
      timer = setTimeout(tick, JOB_INTERVAL_MS);
    }
  };
  timer = setTimeout(tick, 90 * 1000);
}

/** Customer / checkout: the storage rules for a zone in plain words (null when none). */
async function policyForDisplay(zoneId, symbol = '') {
  const rules = await getActivePolicy(zoneId);
  if (!rules) return null;
  return { freeDays: rules.freeDays, dailyFee: rules.dailyFee, maxFee: rules.maxFee, text: describePolicy(rules, symbol) };
}

module.exports = {
  DEFAULTS,
  LIMITS,
  RELEASE_STATUS_IDS,
  getActivePolicy,
  snapshotForZone,
  listPolicies,
  upsertPolicy,
  deletePolicy,
  validatePolicyInput,
  describePolicy,
  policyForDisplay,
  computeFromHistory,
  withoutOurFailures,
  computeForBooking,
  applyToPaymentSummary,
  settleOnPayment,
  runStorageJob,
  startStorageFeeJob,
  snapshotStorage,
};
