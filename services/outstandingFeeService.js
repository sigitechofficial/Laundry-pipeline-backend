'use strict';

/**
 * Customer outstanding (unpaid) fees.
 *
 * A cancellation, no-show or reschedule fee that could not be taken when it happened (cash
 * order, no saved card, declined card) becomes a debt the customer owes to the shop of that
 * order ("shop A"). It is:
 *   1. kept here (customer_outstanding_fees, status "open"), with an audit trail;
 *   2. put on the customer's next unpaid bill (appliedBookingId) as its own line — it is added
 *      to what is left to pay, never to the order total, the discount or the commission base;
 *   3. collected with that bill: by card (platform Stripe, same charge code as today) or as cash
 *      by the shop of that order ("shop B"), who then owes it to admin (wallet debit
 *      `outstanding_fee_collected`, raises B's cash due);
 *   4. paid to shop A in full (wallet credit `outstanding_fee_credit`, raises what admin owes A).
 *      A fee from an order no shop had accepted stays with the platform.
 * When a customer has unpaid fees from N orders (runtime setting, default 2) cash booking is
 * blocked: card only.
 *
 * Everything here is safe when the tables are missing (live before the migration): reads return
 * nothing and writes are skipped with a warning, so orders never fail because of this ledger.
 */

const { Op } = require('sequelize');
const { warmCurrencySymbols, currencySymbolOf } = require('../utils/currencySymbols');
const db = require('../models');
const runtimeSettings = require('./Admin/runtimeSettingsService');
const { CANCELLED, REFUNDED } = require('../constants/bookingStatusIds');
const { ValidationError, NotFoundError, ConflictError } = require('../middlewares/universalErrorHandler');

const FEE_TYPES = Object.freeze({ CANCELLATION: 'cancellation', NO_SHOW: 'no_show', RESCHEDULE: 'reschedule', STORAGE: 'storage' });
const FEE_TYPE_LABELS = Object.freeze({
  cancellation: 'Cancellation fee',
  no_show: 'Missed collection / delivery fee',
  reschedule: 'Reschedule fee',
  storage: 'Storage fee',
});
const STATUS = Object.freeze({ OPEN: 'open', COLLECTED: 'collected', WAIVED: 'waived' });

/** Wallet reference types (see services/Agent/agentWalletService.js). */
const WALLET_FEE_CREDIT = 'outstanding_fee_credit';
const WALLET_FEE_COLLECTED = 'outstanding_fee_collected';
/** Shop's share of a fee charged to the customer's card when it happened (admin owes the shop). */
const WALLET_POLICY_FEE_CREDIT = 'policy_fee_credit';

/** The shop's share taken back because the fee went back to the customer with a refund. */
const WALLET_POLICY_FEE_CLAWBACK = 'policy_fee_clawback';

const round = (n) => Math.round((Number(n) || 0) * 100) / 100;
const plain = (row) => (row && typeof row.get === 'function' ? row.get({ plain: true }) : row);

function isMissingTable(err) {
  const code = err?.original?.code || err?.parent?.code || err?.code;
  // A missing column (second migration not run yet) also means "not installed".
  return code === 'ER_NO_SUCH_TABLE' || code === 'ER_BAD_FIELD_ERROR'
    || /doesn't exist|no such table|unknown column/i.test(String(err?.message || ''));
}

/** Run a ledger read/write; a missing table means "feature not installed yet". */
async function guarded(label, fn, fallback) {
  try {
    return await fn();
  } catch (err) {
    if (isMissingTable(err)) {
      console.warn(`[outstandingFees] ${label}: tables not created yet — skipped`);
      return fallback;
    }
    throw err;
  }
}

async function isEnabled() {
  try {
    return await runtimeSettings.getBoolean('outstandingFeesEnabled');
  } catch (_) {
    return true;
  }
}

async function cashBlockThreshold() {
  try {
    const n = await runtimeSettings.getInteger('outstandingFeesCashBlockOrders');
    return Number.isFinite(n) ? n : 2;
  } catch (_) {
    return 2;
  }
}

/** Platform's cut of every customer fee (runtime setting, 0–100; default 0 = all to the shop). */
async function platformSharePercent() {
  try {
    const n = await runtimeSettings.getInteger('policyFeePlatformSharePercent');
    return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : 0;
  } catch (_) {
    return 0;
  }
}

/** Split a fee: the shop that had the order gets its share; no shop → all to the platform. */
function splitShare(amount, hasShop, percent) {
  const total = round(amount);
  if (!hasShop) return { shop: 0, platform: total };
  const platform = round((total * percent) / 100);
  return { shop: round(total - platform), platform };
}

async function logEvent(feeId, action, { bookingId = null, amount = null, actorType = 'system', actorId = null, note = null } = {}, transaction) {
  try {
    await db.customerOutstandingFeeEvent.create(
      { feeId, action, bookingId, amount, actorType, actorId, note: note ? String(note).slice(0, 500) : null },
      transaction ? { transaction } : undefined
    );
  } catch (err) {
    console.warn(`[outstandingFees] event ${action} for fee ${feeId} not saved:`, err.message);
  }
}

async function shopNames(shopIds) {
  const ids = [...new Set(shopIds.map(Number).filter((id) => Number.isFinite(id) && id > 0))];
  const map = new Map();
  if (!ids.length) return map;
  const rows = await db.bussinessInformation.findAll({
    where: { shopAddressId: ids },
    attributes: ['shopAddressId', 'shopName'],
    raw: true,
  });
  for (const r of rows) map.set(Number(r.shopAddressId), r.shopName || `Shop #${r.shopAddressId}`);
  for (const id of ids) if (!map.has(id)) map.set(id, `Shop #${id}`);
  return map;
}

function fmtDate(d) {
  try {
    return new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Europe/London' });
  } catch (_) {
    return '';
  }
}

/** Customer-facing reason line, e.g. "Cancellation fee — order #2176 cancelled on 4 Dec 2026". */
function describeReason(feeType, orderLabel, detail, when = new Date()) {
  const base = {
    cancellation: `Cancellation fee — order #${orderLabel} was cancelled on ${fmtDate(when)}`,
    no_show: `Missed collection / delivery fee — no one was available for order #${orderLabel} on ${fmtDate(when)}`,
    reschedule: `Reschedule fee — order #${orderLabel} was rescheduled on ${fmtDate(when)}`,
    storage: `Storage fee — items from order #${orderLabel} were kept at the shop after a missed delivery`,
  }[feeType] || `Fee for order #${orderLabel}`;
  return detail ? `${base} (${String(detail).slice(0, 200)})` : base;
}

/**
 * Record a fee the customer did not pay. Idempotent per (feeType, sourceRefId). Never throws:
 * the cancel / no-show / reschedule it belongs to has already happened.
 */
async function recordUnpaidFee({ feeType, sourceRefId, bookingId, amount, currency, detail, actorType = 'system', actorId = null }) {
  const value = round(amount);
  if (!Object.values(FEE_TYPES).includes(feeType) || !sourceRefId || !bookingId || value <= 0) return null;
  try {
    if (!(await isEnabled())) return null;
    return await guarded('record', async () => {
      const b = await db.booking.findByPk(bookingId, {
        attributes: ['id', 'customerId', 'zoneId', 'orderTrackId', 'laundryShopId'],
      });
      if (!b) return null;
      let code = String(currency || '').trim().toUpperCase();
      if (!/^[A-Z]{3}$/.test(code)) {
        const { zoneCurrencyCode } = require('../utils/zoneCurrency');
        code = await zoneCurrencyCode(b.zoneId);
      }
      let shopUserId = null;
      if (b.laundryShopId) {
        const shop = await db.addressDb.findByPk(b.laundryShopId, { attributes: ['id', 'userId'] });
        shopUserId = shop?.userId || null;
      }
      const orderLabel = b.orderTrackId || b.id;
      const [fee, created] = await db.customerOutstandingFee.findOrCreate({
        where: { feeType, sourceRefId },
        defaults: {
          customerId: b.customerId,
          zoneId: b.zoneId,
          feeType,
          sourceRefId,
          amount: value,
          currency: code,
          reason: describeReason(feeType, orderLabel, detail),
          status: STATUS.OPEN,
          sourceBookingId: b.id,
          sourceOrderTrackId: b.orderTrackId || null,
          sourceShopId: b.laundryShopId || null,
          sourceShopUserId: shopUserId,
        },
      });
      if (created) {
        await logEvent(fee.id, 'created', {
          bookingId: b.id,
          amount: value,
          actorType,
          actorId,
          note: b.laundryShopId
            ? `${FEE_TYPE_LABELS[feeType]} not paid; owed to the order's shop`
            : `${FEE_TYPE_LABELS[feeType]} not paid; no shop had the order, so it is the platform's`,
        });
      }
      return plain(fee);
    }, null);
  } catch (err) {
    console.error(`[outstandingFees] could not record ${feeType} fee for booking ${bookingId}:`, err.message);
    return null;
  }
}

/**
 * A fee charged to the customer's card when it happened (cancellation / no-show / reschedule /
 * storage). The platform received the money; the order's shop gets its share as a credit
 * (admin owes it, paid with its payout). Idempotent per (feeType, sourceRefId). Never throws.
 */
async function recordChargedFee({ feeType, sourceRefId, bookingId, amount, currency, detail, paymentIntentId = null, via = 'card', actorType = 'system', actorId = null }) {
  const method = via === 'cash' ? 'cash' : 'card';
  const value = round(amount);
  if (!Object.values(FEE_TYPES).includes(feeType) || !sourceRefId || !bookingId || value <= 0) return null;
  try {
    if (!(await isEnabled())) return null;
    await warmCurrencySymbols();
    return await guarded('recordCharged', async () => {
      const b = await db.booking.findByPk(bookingId, {
        attributes: ['id', 'customerId', 'zoneId', 'orderTrackId', 'laundryShopId'],
        raw: true,
      });
      if (!b) return null;
      let code = String(currency || '').trim().toUpperCase();
      if (!/^[A-Z]{3}$/.test(code)) {
        const { zoneCurrencyCode } = require('../utils/zoneCurrency');
        code = await zoneCurrencyCode(b.zoneId);
      }
      let shopUserId = null;
      if (b.laundryShopId) {
        const shop = await db.addressDb.findByPk(b.laundryShopId, { attributes: ['id', 'userId'], raw: true });
        shopUserId = shop?.userId || null;
      }
      const percent = await platformSharePercent();
      const share = splitShare(value, !!shopUserId, percent);
      const orderLabel = b.orderTrackId || b.id;
      const names = await shopNames([b.laundryShopId]);
      const shopName = b.laundryShopId ? names.get(Number(b.laundryShopId)) : null;

      return db.sequelize.transaction(async (t) => {
        const now = new Date();
        const [fee, created] = await db.customerOutstandingFee.findOrCreate({
          where: { feeType, sourceRefId },
          defaults: {
            customerId: b.customerId,
            zoneId: b.zoneId,
            feeType,
            sourceRefId,
            amount: value,
            currency: code,
            reason: describeReason(feeType, orderLabel, detail),
            status: STATUS.COLLECTED,
            sourceBookingId: b.id,
            sourceOrderTrackId: b.orderTrackId || null,
            sourceShopId: b.laundryShopId || null,
            sourceShopUserId: shopUserId,
            collectedBookingId: b.id,
            collectedOrderTrackId: b.orderTrackId || null,
            collectedShopId: b.laundryShopId || null,
            collectedShopUserId: shopUserId,
            collectedVia: method,
            collectedAt: now,
            shopShareAmount: share.shop,
            platformShareAmount: share.platform,
            stripePaymentIntentId: paymentIntentId ? String(paymentIntentId).slice(0, 255) : null,
          },
          transaction: t,
        });
        if (!created) return plain(fee); // already recorded (retry)

        let walletId = null;
        if (shopUserId && share.shop > 0) {
          // One row per shop and order: several fees of the same order add up on it.
          const existing = await db.wallet.findOne({
            where: { userId: shopUserId, bookingId: b.id, referenceType: WALLET_POLICY_FEE_CREDIT },
            transaction: t,
            lock: t.LOCK.UPDATE,
          });
          const how = method === 'cash' ? 'paid in cash with the order' : paymentIntentId ? "charged to the customer's card" : 'paid by card with the order';
          const label = `${FEE_TYPE_LABELS[feeType]} for your order #${orderLabel}, ${how}`;
          if (existing) {
            await existing.update({
              amount: round(Number(existing.amount || 0) + share.shop),
              description: `Customer fees for your order #${orderLabel} (admin owes you)`.slice(0, 255),
            }, { transaction: t });
            walletId = existing.id;
          } else {
            const row = await db.wallet.create({
              userId: shopUserId,
              bookingId: b.id,
              referenceType: WALLET_POLICY_FEE_CREDIT,
              amount: share.shop,
              currency: code,
              type: 'credit',
              status: 'completed',
              description: label.slice(0, 255),
            }, { transaction: t });
            walletId = row.id;
          }
          await fee.update({ shopCreditWalletId: walletId }, { transaction: t });
        }
        await logEvent(fee.id, 'created', { bookingId: b.id, amount: value, actorType, actorId, note: `${FEE_TYPE_LABELS[feeType]} charged` }, t);
        await logEvent(fee.id, 'collected', {
          bookingId: b.id,
          amount: value,
          note: paymentIntentId
            ? `Charged to the customer's card (order #${orderLabel}) — Stripe ${paymentIntentId}`
            : `Paid ${method === 'cash' ? 'in cash' : 'by card'} with order #${orderLabel}`,
        }, t);
        await logEvent(fee.id, 'shop_credited', {
          bookingId: b.id,
          amount: share.shop,
          note: shopUserId
            ? `Admin owes ${shopName || 'the shop'} (order #${orderLabel}) ${formatMoney(share.shop, code)}${share.platform > 0 ? ` (platform keeps ${percent}%: ${formatMoney(share.platform, code)})` : ''}`
            : 'No shop had the order: kept by the platform',
        }, t);
        return plain(fee);
      });
    }, null);
  } catch (err) {
    console.error(`[outstandingFees] could not record charged ${feeType} fee for booking ${bookingId}:`, err.message);
    return null;
  }
}

function toPublic(fee, names = new Map()) {
  const f = plain(fee);
  return {
    id: f.id,
    feeType: f.feeType,
    feeTypeLabel: FEE_TYPE_LABELS[f.feeType] || f.feeType,
    amount: round(f.amount),
    currency: f.currency,
    reason: f.reason,
    status: f.status,
    sourceBookingId: f.sourceBookingId,
    sourceOrderTrackId: f.sourceOrderTrackId,
    sourceShopId: f.sourceShopId,
    sourceShopName: f.sourceShopId ? names.get(Number(f.sourceShopId)) || null : null,
    appliedBookingId: f.appliedBookingId,
    collectedBookingId: f.collectedBookingId,
    collectedOrderTrackId: f.collectedOrderTrackId,
    collectedShopId: f.collectedShopId,
    collectedShopName: f.collectedShopId ? names.get(Number(f.collectedShopId)) || null : null,
    collectedVia: f.collectedVia,
    collectedAt: f.collectedAt,
    waivedAt: f.waivedAt,
    waiveReason: f.waiveReason,
    createdAt: f.createdAt,
    shopShareAmount: f.shopShareAmount != null ? round(f.shopShareAmount) : null,
    platformShareAmount: f.platformShareAmount != null ? round(f.platformShareAmount) : null,
    // Taken from the customer's card when it happened (not added to a later bill).
    chargedAtTheTime: f.status === STATUS.COLLECTED && f.collectedVia === 'card'
      && Number(f.collectedBookingId) === Number(f.sourceBookingId) && !!f.stripePaymentIntentId,
  };
}

async function withNames(rows) {
  const names = await shopNames(rows.flatMap((r) => [r.sourceShopId, r.collectedShopId]));
  return rows.map((r) => toPublic(r, names));
}

/** Bookings that can no longer collect anything (a fee put on them goes back to open). */
async function closedBookingIds(bookingIds) {
  const ids = [...new Set(bookingIds.filter(Boolean))];
  if (!ids.length) return new Set();
  const [rows, cancels] = await Promise.all([
    db.booking.findAll({ where: { id: ids }, attributes: ['id', 'bookingStatusId'], raw: true }),
    db.cancelBooking.findAll({ where: { bookingId: ids }, attributes: ['bookingId'], raw: true }),
  ]);
  const closed = new Set(cancels.map((c) => Number(c.bookingId)));
  for (const r of rows) if ([CANCELLED, REFUNDED].includes(Number(r.bookingStatusId))) closed.add(Number(r.id));
  for (const id of ids) if (!rows.some((r) => Number(r.id) === Number(id))) closed.add(Number(id));
  return closed;
}

/** Put fees that sit on a cancelled / missing order back to open-and-free. */
async function releaseStaleApplications(customerId) {
  const held = await db.customerOutstandingFee.findAll({
    where: { customerId, status: STATUS.OPEN, appliedBookingId: { [Op.ne]: null } },
  });
  if (!held.length) return;
  const closed = await closedBookingIds(held.map((f) => f.appliedBookingId));
  for (const fee of held) {
    if (!closed.has(Number(fee.appliedBookingId))) continue;
    const from = fee.appliedBookingId;
    await fee.update({ appliedBookingId: null, appliedAt: null });
    await logEvent(fee.id, 'removed_from_bill', { bookingId: from, note: 'That order was cancelled; the fee moves to the next order' });
  }
}

/**
 * Customer view: what they owe, why, and whether cash booking is blocked.
 * @returns {{ enabled, currency, total, totals, orderCount, cashBlocked, blockThreshold, message, items }}
 */
async function getCustomerSummary(customerId, { currency } = {}) {
  const enabled = await isEnabled();
  const empty = { enabled, currency: currency || null, total: 0, totals: [], orderCount: 0, cashBlocked: false, blockThreshold: 0, message: null, items: [] };
  if (!enabled || !customerId) return empty;
  return guarded('summary', async () => {
    await warmCurrencySymbols();
    await releaseStaleApplications(customerId);
    const rows = await db.customerOutstandingFee.findAll({
      where: { customerId, status: STATUS.OPEN },
      order: [['createdAt', 'ASC']],
    });
    const items = await withNames(rows.map(plain));
    const byCurrency = new Map();
    for (const it of items) byCurrency.set(it.currency, round((byCurrency.get(it.currency) || 0) + it.amount));
    const totals = [...byCurrency.entries()].map(([code, amount]) => ({ currency: code, amount }));
    let want = currency ? String(currency).toUpperCase() : totals[0]?.currency || null;
    if (!want) {
      // Nothing owed: still say "£0.00" in the currency of the customer's latest order.
      const last = await db.booking.findOne({ where: { customerId }, attributes: ['zoneId'], order: [['id', 'DESC']], raw: true });
      if (last?.zoneId) {
        try { want = await require('../utils/zoneCurrency').zoneCurrencyCode(last.zoneId); } catch (_) { want = null; }
      }
    }
    const total = want ? byCurrency.get(want) || 0 : 0;
    const orderCount = new Set(items.map((i) => i.sourceBookingId)).size;
    const blockThreshold = await cashBlockThreshold();
    const cashBlocked = blockThreshold > 0 && orderCount >= blockThreshold;
    let message = null;
    if (items.length) {
      const owe = totals.map((t) => formatMoney(t.amount, t.currency)).join(' + ');
      message = cashBlocked
        ? `You have unpaid fees of ${owe} from ${orderCount} earlier orders. Cash is not available until they are paid — please book with a card. The unpaid fees will be added to this order's bill.`
        : `You have unpaid fees of ${owe} from ${orderCount === 1 ? 'an earlier order' : `${orderCount} earlier orders`}. They will be added to your next order's bill.`;
    }
    const currencySymbol = want ? currencySymbolOf(want).trim() : null;
    return { enabled, currency: want, currencySymbol, total: round(total), totals, orderCount, cashBlocked, blockThreshold, message, items };
  }, empty);
}

/** Uses the currency units table (warmCurrencySymbols must have run; else "GBP 8.00"). */
function formatMoney(amount, code) {
  const sym = currencySymbolOf(code);
  return `${sym}${round(amount).toFixed(2)}`;
}

/** Throws when the customer may not book with cash. */
async function assertCashAllowed(customerId) {
  const s = await getCustomerSummary(customerId);
  if (s.cashBlocked) {
    const err = new ValidationError(s.message);
    err.code = 'CASH_BLOCKED_UNPAID_FEES';
    throw err;
  }
  return s;
}

/** Highest status before the invoice exists (10 = Invoice Generated). */
const LAST_PRE_INVOICE_STATUS = 9;
/** The order is delivered / finished: its bill is final, nothing more is added to it. */
const FINISHED_STATUSES = [16, 17, 23];

/**
 * A booking whose invoice exists takes the fees still sitting on the customer's other orders
 * that have no invoice yet (e.g. an order waiting for a new collection slot after a missed
 * pickup), so the first order actually billed collects them.
 */
async function takeFromUninvoicedOrders(b, code) {
  const status = Number(b.bookingStatusId);
  if (!status || status <= LAST_PRE_INVOICE_STATUS) return;
  const held = await db.customerOutstandingFee.findAll({
    where: {
      customerId: b.customerId,
      status: STATUS.OPEN,
      appliedBookingId: { [Op.and]: [{ [Op.ne]: null }, { [Op.ne]: b.id }] },
      ...(code ? { currency: code } : {}),
    },
  });
  if (!held.length) return;
  const holders = await db.booking.findAll({
    where: { id: [...new Set(held.map((f) => f.appliedBookingId))] },
    attributes: ['id', 'bookingStatusId'],
    raw: true,
  });
  const uninvoiced = new Set(
    holders.filter((h) => Number(h.bookingStatusId) <= LAST_PRE_INVOICE_STATUS).map((h) => Number(h.id))
  );
  for (const fee of held) {
    const from = Number(fee.appliedBookingId);
    if (!uninvoiced.has(from)) continue;
    const [n] = await db.customerOutstandingFee.update(
      { appliedBookingId: null, appliedAt: null },
      { where: { id: fee.id, status: STATUS.OPEN, appliedBookingId: from } }
    );
    if (n) {
      await logEvent(fee.id, 'removed_from_bill', {
        bookingId: from,
        note: `Moved to order #${b.orderTrackId || b.id}, which was billed first`,
      });
    }
  }
}

/**
 * Put the customer's open fees (same currency) on this booking's bill. Only fees not already on
 * another live order are taken (atomic claim); a billed order also takes them from the
 * customer's orders that have no invoice yet. Returns the fees on the bill now.
 */
async function applyFeesToBooking(bookingRow, { currency, actorType = 'system' } = {}) {
  const b = plain(bookingRow);
  if (!b?.id || !b.customerId) return [];
  if (!(await isEnabled())) return [];
  return guarded('apply', async () => {
    await releaseStaleApplications(b.customerId);
    const code = String(currency || '').toUpperCase();
    await takeFromUninvoicedOrders(b, code);
    const free = await db.customerOutstandingFee.findAll({
      where: {
        customerId: b.customerId,
        status: STATUS.OPEN,
        appliedBookingId: null,
        ...(code ? { currency: code } : {}),
      },
      attributes: ['id', 'amount'],
    });
    for (const fee of free) {
      const [n] = await db.customerOutstandingFee.update(
        { appliedBookingId: b.id, appliedAt: new Date() },
        { where: { id: fee.id, status: STATUS.OPEN, appliedBookingId: null } }
      );
      if (n) {
        await logEvent(fee.id, 'added_to_bill', {
          bookingId: b.id,
          amount: round(fee.amount),
          actorType,
          note: `Added to the bill of order #${b.orderTrackId || b.id}`,
        });
      }
    }
    return db.customerOutstandingFee.findAll({ where: { appliedBookingId: b.id, status: STATUS.OPEN }, raw: true });
  }, []);
}

/** Take fees off a booking's bill (they go back to open for the next order). */
async function detachFromBooking(bookingId, note = 'Removed from this bill') {
  return guarded('detach', async () => {
    const rows = await db.customerOutstandingFee.findAll({ where: { appliedBookingId: bookingId, status: STATUS.OPEN } });
    for (const fee of rows) {
      await fee.update({ appliedBookingId: null, appliedAt: null });
      await logEvent(fee.id, 'removed_from_bill', { bookingId, note });
    }
    return rows.length;
  }, 0);
}

/**
 * Add the outstanding fees to a payment summary (mutates and returns it).
 * - Unpaid bill: fees on it (and, with attach, the customer's free open fees) are added to
 *   `amountDueNow`, so every charge path (card auto-charge, agent card charge, cash) takes them.
 * - Paid bill: fees collected with it are shown; fees still marked open on a bill that was really
 *   collected (card or cash) are settled now, any others go back to open.
 * Adds `outstandingFees: { total, currency, collected, items }` (old apps ignore it).
 */
async function applyToPaymentSummary(ps, bookingId, { attach = false } = {}) {
  if (!ps || !bookingId) return ps;
  try {
    const b = await db.booking.findByPk(bookingId, {
      attributes: ['id', 'customerId', 'orderTrackId', 'bookingStatusId', 'paymentType', 'balanceCollectedVia', 'paymentConfirmed', 'laundryShopId'],
      raw: true,
    });
    if (!b) return ps;
    const closed = (await closedBookingIds([b.id])).has(Number(b.id));
    // This order's own storage fee (its own bill line; may make a paid bill due again).
    await require('./storageFeeService').applyToPaymentSummary(ps, b, { closed });
    const fullyPaid = ps.paymentState === 'fully_paid';
    const balanceCollected = b.balanceCollectedVia === 'card' || b.balanceCollectedVia === 'cash';
    const finished = FINISHED_STATUSES.includes(Number(b.bookingStatusId));

    // Fees collected with this bill, except this order's own storage fee (shown as its own line).
    const notOwn = { [Op.not]: { feeType: FEE_TYPES.STORAGE, sourceBookingId: b.id } };
    let collected = await guarded('read', () =>
      db.customerOutstandingFee.findAll({ where: { collectedBookingId: b.id, status: STATUS.COLLECTED, ...notOwn }, raw: true }), []);
    let onBill = await guarded('read', () =>
      db.customerOutstandingFee.findAll({ where: { appliedBookingId: b.id, status: STATUS.OPEN }, raw: true }), []);

    if (closed && onBill.length) {
      await detachFromBooking(b.id, 'That order was cancelled; the fee moves to the next order');
      onBill = [];
    } else if (fullyPaid && onBill.length && balanceCollected) {
      // The balance was collected after the fees were put on the bill: they were paid with it.
      await settleForBooking(b.id, { via: b.balanceCollectedVia, lazy: true });
      collected = await db.customerOutstandingFee.findAll({ where: { collectedBookingId: b.id, status: STATUS.COLLECTED, ...notOwn }, raw: true });
      onBill = [];
    } else if (fullyPaid && onBill.length && finished) {
      await detachFromBooking(b.id, 'The order was marked paid without collecting the fee; it moves to the next order');
      onBill = [];
    } else if (!closed && !finished && !(fullyPaid && balanceCollected) && attach) {
      // Also when the order itself was fully paid at booking: the fees are still left to pay.
      onBill = await applyFeesToBooking(b, { currency: ps.currency });
    }

    if (collected.length) {
      const items = markThisOrder(await withNames(collected), b.id);
      const total = round(items.reduce((s, i) => s + i.amount, 0));
      ps.outstandingFees = { total, currency: ps.currency, collected: true, items, ...splitThisOrder(items) };
      if (ps.paidLater) ps.paidLater = { ...ps.paidLater, totalPaid: round((ps.paidLater.totalPaid || 0) + total) };
    } else if (onBill.length && !closed && !(fullyPaid && (balanceCollected || finished))) {
      const items = markThisOrder(await withNames(onBill), b.id);
      const total = round(items.reduce((s, i) => s + i.amount, 0));
      ps.outstandingFees = { total, currency: ps.currency, collected: false, items, ...splitThisOrder(items) };
      ps.amountDueNow = round((ps.amountDueNow || 0) + total);
      if (ps.paymentState === 'fully_paid') ps.paymentState = 'balance_due';
    }
  } catch (err) {
    console.warn(`[outstandingFees] booking ${bookingId}: summary not adjusted`, err?.message || err);
  }
  return ps;
}

/** Label of this order's own no-show fees on its bill (the customer was not there). */
const NOT_AVAILABLE_LABEL = 'Customer not available fee';

/** Flag the bill's fees that came from this same order (e.g. a missed delivery of it). */
function markThisOrder(items, bookingId) {
  for (const it of items) {
    it.fromThisOrder = Number(it.sourceBookingId) === Number(bookingId);
    if (it.fromThisOrder && it.feeType === FEE_TYPES.NO_SHOW) it.billLabel = NOT_AVAILABLE_LABEL;
  }
  return items;
}

/**
 * New optional keys of `outstandingFees` (old apps ignore them; `total` stays the sum):
 *   notAvailable: { total, count, unitAmount|null } — this order's own no-show fees;
 *   earlierTotal — everything else (fees from the customer's earlier orders).
 */
function splitThisOrder(items) {
  const own = items.filter((i) => i.fromThisOrder && i.feeType === FEE_TYPES.NO_SHOW);
  const ownTotal = round(own.reduce((s, i) => s + i.amount, 0));
  const all = round(items.reduce((s, i) => s + i.amount, 0));
  const amounts = [...new Set(own.map((i) => round(i.amount)))];
  return {
    notAvailable: own.length
      ? { label: NOT_AVAILABLE_LABEL, total: ownTotal, count: own.length, unitAmount: amounts.length === 1 ? amounts[0] : null }
      : null,
    earlierTotal: round(all - ownTotal),
  };
}

/** Total of the open fees on this booking's bill (what a collection must include). */
async function feesOnBill(bookingId) {
  return guarded('onBill', async () => {
    const rows = await db.customerOutstandingFee.findAll({ where: { appliedBookingId: bookingId, status: STATUS.OPEN }, attributes: ['amount'], raw: true });
    return round(rows.reduce((s, r) => s + Number(r.amount || 0), 0));
  }, 0);
}

/**
 * The bill of `bookingId` was collected (`via` card | cash): its fees are paid.
 *  - cash: the collecting shop owes the fee money to admin (wallet debit, raises its cash due);
 *  - every fee: its original shop is credited in full (wallet credit, raises what admin owes it).
 * Idempotent; never throws (the payment itself already succeeded).
 */
async function settleForBooking(bookingId, { via, lazy = false } = {}) {
  // A payment was just taken for the whole amount due, which included this order's own storage
  // fee: record it (never throws). Not on the lazy re-check of a bill that is already paid.
  if (!lazy) await require('./storageFeeService').settleOnPayment(bookingId, { via });
  try {
    return await guarded('settle', async () => {
      const fees = await db.customerOutstandingFee.findAll({ where: { appliedBookingId: bookingId, status: STATUS.OPEN } });
      if (!fees.length) return { settled: 0 };
      const percent = await platformSharePercent();
      const b = await db.booking.findByPk(bookingId, { attributes: ['id', 'orderTrackId', 'laundryShopId', 'paymentType', 'balanceCollectedVia'], raw: true });
      const method = via || b?.balanceCollectedVia || (b?.paymentType === 'cash' ? 'cash' : 'card');
      let collectorUserId = null;
      if (b?.laundryShopId) {
        const shop = await db.addressDb.findByPk(b.laundryShopId, { attributes: ['userId'], raw: true });
        collectorUserId = shop?.userId || null;
      }
      const orderLabel = b?.orderTrackId || bookingId;
      const names = await shopNames(fees.map((f) => f.sourceShopId));

      return db.sequelize.transaction(async (t) => {
        const total = round(fees.reduce((s, f) => s + Number(f.amount || 0), 0));
        const currency = fees[0].currency;
        let cashWalletId = null;
        if (method === 'cash' && collectorUserId) {
          const existing = await db.wallet.findOne({
            where: { userId: collectorUserId, bookingId, referenceType: WALLET_FEE_COLLECTED },
            transaction: t,
          });
          const fromOrders = [...new Set(fees.map((f) => `#${f.sourceOrderTrackId || f.sourceBookingId}`))].join(', ');
          const row = existing || await db.wallet.create({
            userId: collectorUserId,
            bookingId,
            referenceType: WALLET_FEE_COLLECTED,
            amount: total,
            currency,
            type: 'debit',
            status: 'completed',
            description: `Customer's unpaid fees (orders ${fromOrders}) collected in cash with order #${orderLabel} — hand to admin`.slice(0, 255),
          }, { transaction: t });
          cashWalletId = row.id;
        }

        // One credit per original shop on this collecting booking.
        const byShopUser = new Map();
        for (const f of fees) {
          if (!f.sourceShopUserId) continue;
          const k = Number(f.sourceShopUserId);
          byShopUser.set(k, [...(byShopUser.get(k) || []), f]);
        }
        const creditIds = new Map();
        for (const [shopUserId, list] of byShopUser) {
          const amount = round(list.reduce((s, f) => s + splitShare(f.amount, true, percent).shop, 0));
          if (amount <= 0) continue; // platform keeps 100%
          const existing = await db.wallet.findOne({
            where: { userId: shopUserId, bookingId, referenceType: WALLET_FEE_CREDIT },
            transaction: t,
          });
          const orders = [...new Set(list.map((f) => `#${f.sourceOrderTrackId || f.sourceBookingId}`))].join(', ');
          const row = existing || await db.wallet.create({
            userId: shopUserId,
            bookingId,
            referenceType: WALLET_FEE_CREDIT,
            amount,
            currency: list[0].currency,
            type: 'credit',
            status: 'completed',
            description: `Customer's unpaid fee for your order ${orders}, collected ${method === 'cash' ? 'in cash' : 'by card'} with order #${orderLabel}`.slice(0, 255),
          }, { transaction: t });
          creditIds.set(shopUserId, row.id);
        }

        const now = new Date();
        for (const f of fees) {
          await f.update({
            status: STATUS.COLLECTED,
            collectedBookingId: bookingId,
            collectedOrderTrackId: b?.orderTrackId || null,
            collectedShopId: b?.laundryShopId || null,
            collectedShopUserId: collectorUserId,
            collectedVia: method,
            collectedAt: now,
            shopCreditWalletId: f.sourceShopUserId ? creditIds.get(Number(f.sourceShopUserId)) || null : null,
            cashCollectedWalletId: cashWalletId,
            shopShareAmount: splitShare(f.amount, !!f.sourceShopUserId, percent).shop,
            platformShareAmount: splitShare(f.amount, !!f.sourceShopUserId, percent).platform,
          }, { transaction: t });
          await logEvent(f.id, 'collected', {
            bookingId,
            amount: round(f.amount),
            note: method === 'cash'
              ? `Collected in cash by ${b?.laundryShopId ? names.get(Number(b.laundryShopId)) || 'the shop' : 'the shop'} with order #${orderLabel}; that shop hands it to admin`
              : `Collected by card with order #${orderLabel}`,
          }, t);
          const share = splitShare(f.amount, !!f.sourceShopUserId, percent);
          await logEvent(f.id, 'shop_credited', {
            bookingId,
            amount: share.shop,
            note: f.sourceShopUserId
              ? `Admin owes ${names.get(Number(f.sourceShopId)) || 'the original shop'} (order #${f.sourceOrderTrackId || f.sourceBookingId}) ${formatMoney(share.shop, f.currency)}${share.platform > 0 ? ` (platform keeps ${percent}%: ${formatMoney(share.platform, f.currency)})` : ''}`
              : 'No shop had the original order: kept by the platform',
          }, t);
        }
        return { settled: fees.length, total, via: method };
      });
    }, { settled: 0 });
  } catch (err) {
    console.error(`[outstandingFees] settle for booking ${bookingId} failed:`, err.message);
    return { settled: 0, error: err.message };
  }
}

/**
 * After a refund on this order: take back the shops' share of this order's own customer fees
 * (no-show, reschedule, storage, cancellation) that went back to the customer.
 *  - a fee with its own / a known card payment: what that payment can no longer cover;
 *  - a fee paid inside the order's payment (or in cash): only once nothing is left to refund.
 * Works out the total and writes the difference, so running it again changes nothing.
 * @param {Array} charges the refund preview's card payments after the refund
 * @returns {Promise<number>} what was taken back now
 */
async function clawbackRefundedFees(bookingId, { charges = [], nothingLeft = false } = {}) {
  const fees = await guarded('clawback', () => db.customerOutstandingFee.findAll({
    where: { sourceBookingId: bookingId, collectedBookingId: bookingId, status: STATUS.COLLECTED, sourceShopUserId: { [Op.ne]: null } },
    raw: true,
  }), []);
  if (!fees.length) return 0;

  const byPayment = new Map();
  for (const f of fees) {
    const key = f.stripePaymentIntentId || '';
    byPayment.set(key, [...(byPayment.get(key) || []), f]);
  }
  const goneByShop = new Map();
  for (const [intentId, list] of byPayment) {
    const total = round(list.reduce((t, f) => t + Number(f.amount), 0));
    let gone = nothingLeft ? total : 0;
    if (intentId) {
      const payment = charges.find((c) => c.paymentIntentId === intentId);
      if (!payment || payment.status !== 'succeeded') continue; // not readable now
      gone = Number(payment.refunded) > 0 ? round(Math.max(0, total - Number(payment.refundable))) : 0;
    }
    if (gone <= 0 || total <= 0) continue;
    for (const f of list) {
      const share = Number(f.shopShareAmount) * Math.min(1, gone / total);
      goneByShop.set(Number(f.sourceShopUserId), (goneByShop.get(Number(f.sourceShopUserId)) || 0) + share);
    }
  }

  let taken = 0;
  const label = fees[0].sourceOrderTrackId || bookingId;
  for (const [userId, target] of goneByShop) {
    taken += await db.sequelize.transaction(async (transaction) => {
      await db.booking.findByPk(bookingId, { attributes: ['id'], paranoid: false, transaction, lock: transaction.LOCK.UPDATE });
      const [row, created] = await db.wallet.findOrCreate({
        where: { userId, bookingId, referenceType: WALLET_POLICY_FEE_CLAWBACK },
        defaults: {
          amount: round(target),
          currency: fees[0].currency,
          type: 'debit',
          status: 'completed',
          description: `Customer fee of order #${label} given back to the customer (refund)`,
        },
        transaction,
      });
      if (created) return round(target);
      const more = round(target - Number(row.amount));
      if (more < 0.01) return 0;
      await row.update({ amount: round(target) }, { transaction });
      return more;
    });
  }
  return round(taken);
}

async function waiveFee(feeId, { adminId, reason }) {
  const why = String(reason || '').trim();
  if (why.length < 3) throw new ValidationError('Write why the fee is waived');
  const fee = await db.customerOutstandingFee.findByPk(feeId);
  if (!fee) throw new NotFoundError('Unpaid fee not found');
  if (fee.status !== STATUS.OPEN) throw new ConflictError(`This fee is already ${fee.status}`);
  const from = fee.appliedBookingId;
  await fee.update({ status: STATUS.WAIVED, waivedAt: new Date(), waivedBy: adminId || null, waiveReason: why.slice(0, 500), appliedBookingId: null, appliedAt: null });
  await logEvent(fee.id, 'waived', { bookingId: from, amount: round(fee.amount), actorType: 'admin', actorId: adminId || null, note: why });
  return (await withNames([plain(fee)]))[0];
}

/** Admin ledger list with filters and paging. */
async function adminList({ status, customerId, shopId, feeType, search, zoneId, page = 1, limit = 20, exportAll = false } = {}) {
  return guarded('adminList', async () => {
    await warmCurrencySymbols();
    const where = {};
    if (status) where.status = status;
    if (feeType) where.feeType = feeType;
    // Zone staff: fees from orders in their zone, in the list and in the totals.
    if (zoneId) where.zoneId = Number(zoneId);
    if (customerId) where.customerId = Number(customerId);
    if (shopId) where[Op.or] = [{ sourceShopId: Number(shopId) }, { collectedShopId: Number(shopId) }];
    if (search) {
      const s = String(search).trim();
      const n = Number(s.replace(/^#/, ''));
      where[Op.and] = [{
        [Op.or]: [
          { sourceOrderTrackId: { [Op.like]: `%${s}%` } },
          { collectedOrderTrackId: { [Op.like]: `%${s}%` } },
          ...(Number.isFinite(n) ? [{ sourceBookingId: n }, { collectedBookingId: n }, { customerId: n }] : []),
        ],
      }];
    }
    const pageN = Math.max(1, Number(page) || 1);
    // CSV export (export=1) may take up to 5000 rows in one page.
    const lim = Math.min(exportAll ? 5000 : 200, Math.max(1, Number(limit) || 20));
    const { rows, count } = await db.customerOutstandingFee.findAndCountAll({
      where,
      order: [['createdAt', 'DESC']],
      offset: (pageN - 1) * lim,
      limit: lim,
      include: [{ model: db.users, as: 'customer', attributes: ['id', 'firstName', 'lastName', 'email', 'phoneNum', 'countryCode'], required: false }],
    });
    const list = await withNames(rows.map(plain));
    rows.forEach((r, i) => {
      const c = r.customer;
      list[i].customer = c ? { id: c.id, name: [c.firstName, c.lastName].filter(Boolean).join(' ') || `Customer #${c.id}`, email: c.email, phone: c.phoneNum, countryCode: c.countryCode || null } : { id: r.customerId };
      list[i].moneyFlow = describeMoneyFlow(list[i]);
    });
    const totals = await db.customerOutstandingFee.findAll({
      attributes: ['status', 'currency', [db.sequelize.fn('SUM', db.sequelize.col('amount')), 'amount'], [db.sequelize.fn('COUNT', db.sequelize.col('id')), 'count']],
      ...(zoneId ? { where: { zoneId: Number(zoneId) } } : {}),
      group: ['status', 'currency'],
      raw: true,
    });
    return {
      rows: list,
      totals: totals.map((t) => ({ status: t.status, currency: t.currency, amount: round(t.amount), count: Number(t.count) })),
      pagination: { page: pageN, limit: lim, total: count, pages: Math.max(1, Math.ceil(count / lim)) },
    };
  }, { rows: [], totals: [], pagination: { page: 1, limit: 20, total: 0, pages: 1 }, notInstalled: true });
}

/** Plain words for admin: where the money came from and where it goes. */
function describeMoneyFlow(f) {
  const amt = formatMoney(f.amount, f.currency);
  const owner = f.sourceShopName ? `${f.sourceShopName} (order #${f.sourceOrderTrackId || f.sourceBookingId})` : 'the platform (no shop had the order)';
  if (f.status === STATUS.WAIVED) return `Waived — nobody pays ${amt}. ${f.waiveReason ? `Reason: ${f.waiveReason}` : ''}`.trim();
  if (f.status === STATUS.OPEN) {
    return f.appliedBookingId
      ? `Customer owes ${amt}; it is on the bill of order #${f.appliedBookingId}. When paid, it goes to ${owner}.`
      : `Customer owes ${amt}; it will be added to their next order. When paid, it goes to ${owner}.`;
  }
  if (f.givenBack) {
    return `Charged to the customer, then given back with a refund. ${f.sourceShopName || 'The shop'} does not keep it: its share was taken back.`;
  }
  const shopPart = f.shopShareAmount != null ? round(f.shopShareAmount) : round(f.amount);
  const platformPart = f.platformShareAmount != null ? round(f.platformShareAmount) : 0;
  const to = !f.sourceShopName
    ? 'kept by the platform'
    : shopPart > 0
      ? `admin owes ${owner} ${formatMoney(shopPart, f.currency)} (added to its payout)${platformPart > 0 ? `; platform keeps ${formatMoney(platformPart, f.currency)}` : ''}`
      : `kept by the platform (platform share 100%)`;
  if (f.chargedAtTheTime) {
    return `Charged to the customer's card when it happened (order #${f.sourceOrderTrackId || f.sourceBookingId}); ${to}.`;
  }
  const by = f.collectedVia === 'cash'
    ? `in cash by ${f.collectedShopName || 'the shop'} with order #${f.collectedOrderTrackId || f.collectedBookingId} — that shop owes admin ${amt}`
    : `by card (platform Stripe) with order #${f.collectedOrderTrackId || f.collectedBookingId}`;
  return `Collected ${by}; ${to}.`;
}

/** Admin order detail: fees that came from this order, and fees on / collected with this bill. */
async function forBooking(bookingId) {
  return guarded('forBooking', async () => {
    await warmCurrencySymbols();
    const [fromThisOrder, onThisBill] = await Promise.all([
      db.customerOutstandingFee.findAll({ where: { sourceBookingId: bookingId }, raw: true }),
      db.customerOutstandingFee.findAll({
        where: { [Op.or]: [{ collectedBookingId: bookingId }, { appliedBookingId: bookingId, status: STATUS.OPEN }] },
        raw: true,
      }),
    ]);
    const givenBack = await db.wallet.sum('amount', {
      where: { bookingId, referenceType: WALLET_POLICY_FEE_CLAWBACK, status: 'completed' },
    });
    const from = await withNames(fromThisOrder);
    const on = await withNames(onThisBill);
    // A refund gave all of this order's collected fees back: admin owes the shop nothing for them.
    const shopShares = round(from.filter((f) => f.status === STATUS.COLLECTED && f.sourceShopName)
      .reduce((s, f) => s + Number(f.shopShareAmount != null ? f.shopShareAmount : f.amount), 0));
    const allGivenBack = shopShares > 0 && Number(givenBack) >= shopShares - 0.005;
    for (const f of [...from, ...on]) {
      f.givenBack = allGivenBack && f.status === STATUS.COLLECTED && Number(f.sourceBookingId) === Number(bookingId);
      f.moneyFlow = describeMoneyFlow(f);
    }
    const sum = (list) => round(list.reduce((s, f) => s + f.amount, 0));
    const forOtherShops = on.filter((f) => f.status === STATUS.COLLECTED && f.collectedVia === 'cash');
    return {
      fromThisOrder: from,
      onThisBill: on,
      totals: {
        fromThisOrderOpen: sum(from.filter((f) => f.status === STATUS.OPEN)),
        fromThisOrderCollected: sum(from.filter((f) => f.status === STATUS.COLLECTED)),
        onThisBill: sum(on),
        // Shops' share of this order's fees that went back to the customer with a refund.
        shopShareGivenBack: round(givenBack),
        cashCollectedForAdmin: sum(forOtherShops),
      },
    };
  }, { fromThisOrder: [], onThisBill: [], totals: {} });
}

/** Shop settlement view: what this shop is owed / owes because of customers' unpaid fees. */
async function shopSummary(shopAddressId) {
  return guarded('shopSummary', async () => {
    const id = Number(shopAddressId);
    const [own, collectedHere] = await Promise.all([
      db.customerOutstandingFee.findAll({ where: { sourceShopId: id }, raw: true }),
      db.customerOutstandingFee.findAll({ where: { collectedShopId: id, status: STATUS.COLLECTED, collectedVia: 'cash' }, raw: true }),
    ]);
    const sum = (list) => round(list.reduce((s, f) => s + Number(f.amount || 0), 0));
    const shopPart = (list) => round(list.reduce((s, f) => s + Number(f.shopShareAmount != null ? f.shopShareAmount : f.amount || 0), 0));
    const chargedNow = own.filter((f) => f.status === STATUS.COLLECTED && f.collectedVia === 'card'
      && Number(f.collectedBookingId) === Number(f.sourceBookingId) && f.stripePaymentIntentId);
    return {
      owedToShopAwaitingCustomer: sum(own.filter((f) => f.status === STATUS.OPEN)),
      // The shop's share of collected fees (what admin owes it for them).
      owedToShopCollected: shopPart(own.filter((f) => f.status === STATUS.COLLECTED && f.sourceShopUserId)),
      chargedByCardAtTheTime: shopPart(chargedNow.filter((f) => f.sourceShopUserId)),
      waived: sum(own.filter((f) => f.status === STATUS.WAIVED)),
      cashCollectedForAdmin: sum(collectedHere),
      counts: {
        open: own.filter((f) => f.status === STATUS.OPEN).length,
        collected: own.filter((f) => f.status === STATUS.COLLECTED).length,
        collectedHere: collectedHere.length,
      },
    };
  }, null);
}

async function feeEvents(feeId) {
  return guarded('events', () => db.customerOutstandingFeeEvent.findAll({ where: { feeId }, order: [['createdAt', 'ASC'], ['id', 'ASC']], raw: true }), []);
}

/**
 * Create ledger rows for unpaid fees that happened before this feature (idempotent).
 * cancellation: cancelBookings.feeStatus = 'owed'; no-show / reschedule: cash orders only
 * (whether a card fee was charged was never stored).
 */
async function backfill() {
  const out = { cancellation: 0, no_show: 0, reschedule: 0 };
  const cancels = await db.cancelBooking.findAll({ where: { feeStatus: 'owed', feeOwed: { [Op.gt]: 0 } }, raw: true });
  for (const c of cancels) {
    if (await recordUnpaidFee({ feeType: FEE_TYPES.CANCELLATION, sourceRefId: c.id, bookingId: c.bookingId, amount: c.feeOwed, currency: c.feeCurrency, detail: c.feeError })) out.cancellation++;
  }
  const attempts = await db.bookingAttempt.findAll({
    where: { status: 'failed', feeWaived: false, feeAmount: { [Op.gt]: 0 } },
    include: [{ model: db.booking, as: 'booking', attributes: ['paymentType'], where: { paymentType: 'cash' }, required: true }],
  });
  for (const a of attempts) {
    if (await recordUnpaidFee({ feeType: FEE_TYPES.NO_SHOW, sourceRefId: a.id, bookingId: a.bookingId, amount: a.feeAmount, currency: a.feeCurrency })) out.no_show++;
  }
  const reschedules = await db.bookingReschedule.findAll({ where: { charge: { [Op.gt]: 0 } }, raw: true });
  for (const r of reschedules) {
    const b = await db.booking.findByPk(r.bookingId, { attributes: ['paymentType'], raw: true });
    if (b?.paymentType !== 'cash') continue;
    if (await recordUnpaidFee({ feeType: FEE_TYPES.RESCHEDULE, sourceRefId: r.id, bookingId: r.bookingId, amount: r.charge })) out.reschedule++;
  }
  return out;
}

module.exports = {
  clawbackRefundedFees,
  FEE_TYPES,
  FEE_TYPE_LABELS,
  STATUS,
  WALLET_FEE_CREDIT,
  WALLET_FEE_COLLECTED,
  WALLET_POLICY_FEE_CREDIT,
  isEnabled,
  platformSharePercent,
  splitShare,
  recordUnpaidFee,
  recordChargedFee,
  getCustomerSummary,
  assertCashAllowed,
  applyFeesToBooking,
  detachFromBooking,
  applyToPaymentSummary,
  feesOnBill,
  settleForBooking,
  waiveFee,
  adminList,
  forBooking,
  shopSummary,
  feeEvents,
  backfill,
  describeMoneyFlow,
  describeReason,
  formatMoney,
};
