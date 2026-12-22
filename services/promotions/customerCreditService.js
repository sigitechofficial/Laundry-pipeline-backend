'use strict';

/**
 * Customer credit ledger: cashback is paid as in-app credit (docs/CASHBACK_CREDIT_PLAN.md).
 *
 * Lots (EARN, RESTORE, positive ADJUST) carry `remainingAmount` and `expiresAt`. Spending takes
 * from the lots that expire first and records allocations, so releasing a hold puts the money
 * back in the same lots. Balance = remaining of live lots; it never goes negative.
 *
 * SPEND: HELD (invoice priced) → COMMITTED (invoice paid) | RELEASED (cancelled / re-priced).
 * A booking can have two spends: PREPAID (its part of the booking payment, the card pays the
 * rest) and INVOICE (a discount on what is still to pay). Both commit, release and restore
 * together; only INVOICE is part of billingDetails.discount.
 * Every write locks the customer's lots, and every movement has a unique idempotency key.
 *
 * Currency: every entry stores its own. Credit earned on an order is in that order's
 * currency (its redemption's / zone's); a reversal, restore or expiry is in the currency
 * of the entry it moves; an invoice only spends lots in its own currency. Admin
 * adjustments use the customer's credit currency (see customerCreditCurrency). Nothing
 * falls back to a platform currency.
 */

const { Op } = require('sequelize');
const {
  customerCreditEntry: Entry,
  customerCreditAllocation: Allocation,
  sequelize,
} = require('../../models');
const { toMinor, fromMinor } = require('./moneyUtils');
const { creditForPrepaidMinor } = require('./creditAtBooking');
const { zoneCurrency } = require('../../utils/zoneCurrency');
const { warmCurrencySymbols, currencySymbolOf } = require('../../utils/currencySymbols');
const { currencyOfCode } = require('../../utils/resolveDisplayCurrency');
const { requireCurrencyCode } = require('../../utils/requireCurrency');
const { ValidationError } = require('../../middlewares/universalErrorHandler');

const DAY_MS = 24 * 60 * 60 * 1000;
const LOT_TYPES = ['EARN', 'RESTORE', 'ADJUST'];
const DEFAULT_EXPIRY_DAYS = 365;
const INVOICE = 'INVOICE';
const PREPAID = 'PREPAID';

const keys = {
  cashback: (bookingId, promotionId) => `cashback-booking-${bookingId}-promo-${promotionId}`,
  spend: (bookingId) => `spend-booking-${bookingId}`,
  prepaid: (bookingId) => `prepaid-booking-${bookingId}`,
  reverse: (lotId) => `reverse-lot-${lotId}`,
  restore: (spendId) => `restore-spend-${spendId}`,
  // Part of a paid invoice's credit given back (items removed); one per amount kept.
  restorePart: (spendId, keptMinor) => `restore-part-spend-${spendId}-${keptMinor}`,
  expire: (lotId) => `expire-lot-${lotId}`,
  discountCredit: (bookingId, promotionId) => `discount-credit-booking-${bookingId}-promo-${promotionId}`,
  referralReward: (referralId) => `referral-reward-${referralId}`,
};

/** Days until new credit expires: CUSTOMER_CREDIT_EXPIRY_DAYS, 0 = never. */
function expiryDays(env = process.env) {
  const raw = env.CUSTOMER_CREDIT_EXPIRY_DAYS;
  if (raw == null || String(raw).trim() === '') return DEFAULT_EXPIRY_DAYS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_EXPIRY_DAYS;
}

function expiresAtFrom(now = new Date()) {
  const days = expiryDays();
  return days ? new Date(now.getTime() + days * DAY_MS) : null;
}

function inTransaction(fn, outer) {
  if (outer) return fn(outer);
  return sequelize.transaction((t) => fn(t));
}

const liveLotWhere = (customerId, now, currency) => ({
  customerId,
  type: LOT_TYPES,
  ...(currency ? { currency } : {}),
  remainingAmount: { [Op.gt]: 0 },
  [Op.or]: [{ expiresAt: null }, { expiresAt: { [Op.gt]: now } }],
});

/** The customer's live lots (in `currency`, when given), soonest expiry first, locked. */
async function lockLots(customerId, t, currency = null, now = new Date()) {
  return Entry.findAll({
    where: liveLotWhere(customerId, now, currency),
    order: [[sequelize.literal('expiresAt IS NULL'), 'ASC'], ['expiresAt', 'ASC'], ['id', 'ASC']],
    lock: t.LOCK.UPDATE,
    transaction: t,
  });
}

/**
 * Lock every credit lot of the customer (spent or not) for this transaction. Credit changes of
 * one customer then run one at a time: a parallel re-pricing of the same invoice waits here
 * instead of acting on rows it read before the other one committed (that lost credit).
 */
async function lockCustomerLots(customerId, t) {
  if (!customerId) return;
  await Entry.findAll({
    where: { customerId, type: LOT_TYPES },
    attributes: ['id'],
    order: [['id', 'ASC']],
    lock: t.LOCK.UPDATE,
    transaction: t,
  });
}

/** Take up to amountMinor from the lots (FIFO), recording allocations against entry. */
async function allocateFromLots(lots, entry, amountMinor, t) {
  let left = amountMinor;
  for (const lot of lots) {
    if (left <= 0) break;
    const available = toMinor(lot.remainingAmount);
    const take = Math.min(available, left);
    if (take <= 0) continue;
    await lot.update({ remainingAmount: fromMinor(available - take) }, { transaction: t });
    await Allocation.create({ spendEntryId: entry.id, lotEntryId: lot.id, amount: fromMinor(take) }, { transaction: t });
    left -= take;
  }
  return amountMinor - left;
}

/** Put a spend's allocations back into their lots. */
async function restoreAllocations(entry, t) {
  // Locking read: always the latest rows, never an older snapshot of this transaction.
  const allocations = await Allocation.findAll({ where: { spendEntryId: entry.id }, lock: t.LOCK.UPDATE, transaction: t });
  for (const a of allocations) {
    const lot = await Entry.findByPk(a.lotEntryId, { lock: t.LOCK.UPDATE, transaction: t });
    if (!lot) continue;
    await lot.update({ remainingAmount: fromMinor(toMinor(lot.remainingAmount) + toMinor(a.amount)) }, { transaction: t });
  }
  return allocations.length;
}

// ─── Read ───────────────────────────────────────────────────────────────────

/**
 * ISO code the customer's credit is kept and spent in: their default address zone's
 * currency (what their orders are priced in), else their latest credit's. Null when
 * neither exists — the currency is then unknown, never a platform guess.
 */
async function customerCreditCurrency(customerId, transaction) {
  // The currency the customer's orders are priced in: their default address zone's;
  // else (no address yet) their latest credit's; null when neither exists.
  const { addressDb } = require('../../models');
  const address = await addressDb.findOne({
    where: { userId: customerId, isDefault: true },
    attributes: ['id', 'zoneId'],
    order: [['id', 'DESC']],
    transaction,
  });
  const zoneCode = address?.zoneId ? (await zoneCurrency(address.zoneId)).currencyCode : '';
  if (zoneCode) return String(zoneCode).toUpperCase();
  const latest = await Entry.findOne({
    where: { customerId },
    attributes: ['currency'],
    order: [['id', 'DESC']],
    transaction,
  });
  return latest?.currency ? String(latest.currency).toUpperCase() : null;
}

/**
 * Credit per currency — credit only pays invoices in its own currency, so amounts in
 * different currencies are never added together.
 *
 * Top level = the customer's spendable currency (their default address zone's, else
 * their latest credit's): { currency, currencySymbol, balance, held, expiringSoon }.
 * `balances` lists every currency the customer holds credit in (same fields), so
 * credit left in another zone's currency stays visible. held = on unpaid invoices.
 */
async function getBalance(customerId, now = new Date()) {
  const [lots, held] = await Promise.all([
    Entry.findAll({
      where: liveLotWhere(customerId, now),
      attributes: ['remainingAmount', 'expiresAt', 'currency'],
      order: [[sequelize.literal('expiresAt IS NULL'), 'ASC'], ['expiresAt', 'ASC']],
    }),
    Entry.findAll({ where: { customerId, type: 'SPEND', status: 'HELD' }, attributes: ['amount', 'currency'] }),
  ]);
  await warmCurrencySymbols();
  const soonLimit = new Date(now.getTime() + 30 * DAY_MS);
  const code = (c) => (c ? String(c).toUpperCase() : null);

  const byCurrency = new Map();
  const bucket = (c) => {
    if (!byCurrency.has(c)) byCurrency.set(c, { lots: [], heldMinor: 0 });
    return byCurrency.get(c);
  };
  for (const lot of lots) bucket(code(lot.currency)).lots.push(lot);
  for (const e of held) bucket(code(e.currency)).heldMinor += Math.abs(toMinor(e.amount));

  const summarize = (currency) => {
    const b = byCurrency.get(currency) || { lots: [], heldMinor: 0 };
    const soon = b.lots.filter((l) => l.expiresAt && new Date(l.expiresAt) <= soonLimit);
    return {
      currency,
      currencySymbol: currency ? currencySymbolOf(currency) : null,
      balance: fromMinor(b.lots.reduce((s, l) => s + toMinor(l.remainingAmount), 0)),
      held: fromMinor(b.heldMinor),
      expiringSoon: soon.length
        ? { amount: fromMinor(soon.reduce((s, l) => s + toMinor(l.remainingAmount), 0)), expiresAt: soon[0].expiresAt }
        : null,
    };
  };

  const spendable = code(await customerCreditCurrency(customerId));
  return {
    ...summarize(spendable),
    balances: [...byCurrency.keys()].map(summarize),
  };
}

const HISTORY_TEXT = {
  EARN: 'Cashback',
  RESTORE: 'Credit returned',
  ADJUST: 'Adjustment',
  SPEND: 'Used on order',
  REVERSE: 'Cashback taken back',
  EXPIRE: 'Expired',
};

/** Ledger lines for the customer, newest first. Released holds are hidden (nothing moved). */
async function getHistory(customerId, { page = 1, limit = 20 } = {}) {
  const size = Math.min(100, Math.max(1, Number(limit) || 20));
  const offset = (Math.max(1, Number(page) || 1) - 1) * size;
  const { rows, count } = await Entry.findAndCountAll({
    where: { customerId, [Op.not]: { type: 'SPEND', status: 'RELEASED' } },
    order: [['createdAt', 'DESC'], ['id', 'DESC']],
    limit: size,
    offset,
  });
  return {
    total: count,
    page: Math.max(1, Number(page) || 1),
    limit: size,
    entries: rows.map((e) => ({
      id: e.id,
      type: e.type,
      status: e.status,
      title: e.type === 'SPEND' && e.status === 'HELD' ? 'Held for order'
        : isDiscountCredit(e) ? 'Discount credit'
          : HISTORY_TEXT[e.type],
      description: e.description || null,
      amount: Number(e.amount),
      currency: e.currency,
      remainingAmount: e.remainingAmount != null ? Number(e.remainingAmount) : null,
      expiresAt: e.expiresAt,
      bookingId: e.bookingId,
      promotionId: e.promotionId,
      // SPEND: 'PREPAID' paid part of the booking payment, 'INVOICE' came off the bill.
      purpose: e.type === 'SPEND' ? e.purpose : null,
      reason: e.actorType === 'admin' ? e.reason : null,
      createdAt: e.createdAt,
    })),
  };
}

/** Credit the customer can spend now on an order in `currency`. */
async function availableIn(customerId, currency, now = new Date()) {
  const lots = await Entry.findAll({ where: liveLotWhere(customerId, now, currency), attributes: ['remainingAmount'] });
  return fromMinor(lots.reduce((s, l) => s + toMinor(l.remainingAmount), 0));
}

/** Credit used on a booking's invoice (held or committed), positive, in its currency. */
async function spentOnBooking(bookingId, transaction) {
  return spentFor(bookingId, INVOICE, transaction);
}

/** Credit that paid part of the booking payment (held or committed), positive. */
async function prepaidOnBooking(bookingId, transaction) {
  return spentFor(bookingId, PREPAID, transaction);
}

/** Credit a booking still holds that a full refund would give back (both purposes). */
async function returnableOnBooking(bookingId, transaction) {
  const rows = await Entry.findAll({
    where: { bookingId, type: ['SPEND', 'RESTORE'] },
    attributes: ['id', 'type', 'status', 'purpose', 'amount', 'sourceEntryId', 'idempotencyKey'],
    transaction,
  });
  // A full restore (refund) closes a spend; a part given back already lowered its amount.
  const restored = new Set(rows
    .filter((e) => e.type === 'RESTORE' && !String(e.idempotencyKey || '').startsWith('restore-part-'))
    .map((e) => Number(e.sourceEntryId)));
  const open = rows.filter((e) => e.type === 'SPEND' && ['HELD', 'COMMITTED'].includes(e.status) && !restored.has(Number(e.id)));
  const sum = (list) => fromMinor(list.reduce((s, e) => s + Math.abs(toMinor(e.amount)), 0));
  return { total: sum(open), atBooking: sum(open.filter((e) => e.purpose === PREPAID)) };
}

async function spentFor(bookingId, purpose, transaction) {
  const rows = await Entry.findAll({
    where: { bookingId, type: 'SPEND', purpose, status: ['HELD', 'COMMITTED'] },
    attributes: ['amount', 'status'],
    transaction,
  });
  return {
    amount: fromMinor(rows.reduce((s, e) => s + Math.abs(toMinor(e.amount)), 0)),
    committed: rows.some((e) => e.status === 'COMMITTED'),
  };
}

// ─── Earn ───────────────────────────────────────────────────────────────────

/**
 * Credit a cashback lot. Idempotent per booking + promotion.
 * @returns {{ entry: object|null, created: boolean }}
 */
async function earnCashback({ customerId, bookingId, promotionId, redemptionId = null, amount, currency, description }, transaction) {
  const amountMinor = toMinor(amount);
  if (!customerId || amountMinor <= 0) return { entry: null, created: false };
  const code = requireCurrencyCode(currency, 'earnCashback');
  return inTransaction(async (t) => {
    const idempotencyKey = keys.cashback(bookingId, promotionId);
    const existing = await Entry.findOne({ where: { idempotencyKey }, transaction: t });
    if (existing) return { entry: existing, created: false };
    const entry = await Entry.create({
      customerId,
      type: 'EARN',
      status: 'POSTED',
      amount: fromMinor(amountMinor),
      remainingAmount: fromMinor(amountMinor),
      currency: code,
      expiresAt: expiresAtFrom(),
      bookingId,
      promotionId,
      redemptionId,
      idempotencyKey,
      description: description || `Cashback from order #${bookingId}`,
      actorType: 'system',
    }, { transaction: t });
    return { entry, created: true };
  }, transaction);
}

/**
 * Credit the part of a promotion's discount the invoice could not take (a card order already
 * paid at booking covered the bill). A system ADJUST lot, so cashback reports stay cashback only.
 * Idempotent per booking + promotion. Taken back on a full refund, like cashback.
 * @returns {{ entry: object|null, created: boolean }}
 */
async function creditUnusedDiscount({ customerId, bookingId, promotionId, amount, currency, description }, transaction) {
  const amountMinor = toMinor(amount);
  if (!customerId || !bookingId || amountMinor <= 0) return { entry: null, created: false };
  const code = requireCurrencyCode(currency, 'creditUnusedDiscount');
  return inTransaction(async (t) => {
    const idempotencyKey = keys.discountCredit(bookingId, promotionId);
    const existing = await Entry.findOne({ where: { idempotencyKey }, transaction: t });
    if (existing) return { entry: existing, created: false };
    const entry = await Entry.create({
      customerId,
      type: 'ADJUST',
      status: 'POSTED',
      amount: fromMinor(amountMinor),
      remainingAmount: fromMinor(amountMinor),
      currency: code,
      expiresAt: expiresAtFrom(),
      bookingId,
      promotionId,
      idempotencyKey,
      description: description || `Unused discount from order #${bookingId}`,
      actorType: 'system',
    }, { transaction: t });
    return { entry, created: true };
  }, transaction);
}

/**
 * The inviter's refer-a-friend reward (services/referrals/referralService.js): a system ADJUST
 * lot with no booking, so cashback reports and an order's credit view never count it.
 * Idempotent per referral. `expiresAt` undefined = the platform credit expiry.
 * @returns {{ entry: object|null, created: boolean }}
 */
async function earnReferralReward({ customerId, referralId, amount, currency, expiresAt, description }, transaction) {
  const amountMinor = toMinor(amount);
  if (!customerId || !referralId || amountMinor <= 0) return { entry: null, created: false };
  const code = requireCurrencyCode(currency, 'earnReferralReward');
  return inTransaction(async (t) => {
    const idempotencyKey = keys.referralReward(referralId);
    const existing = await Entry.findOne({ where: { idempotencyKey }, transaction: t });
    if (existing) return { entry: existing, created: false };
    const entry = await Entry.create({
      customerId,
      type: 'ADJUST',
      status: 'POSTED',
      amount: fromMinor(amountMinor),
      remainingAmount: fromMinor(amountMinor),
      currency: code,
      expiresAt: expiresAt === undefined ? expiresAtFrom() : expiresAt,
      idempotencyKey,
      description: description || 'Referral reward',
      actorType: 'system',
    }, { transaction: t });
    return { entry, created: true };
  }, transaction);
}

/**
 * Take back what is still unspent of one credit lot (a referral reward whose friend's order
 * was refunded). The part already spent stays spent: the balance never goes negative.
 * Idempotent per lot. @returns {{ reversed: number, spent: number }}
 */
async function reverseLot(lotId, { reason, description } = {}, transaction) {
  if (!lotId) return { reversed: 0, spent: 0 };
  return inTransaction(async (t) => {
    const lot = await Entry.findByPk(lotId, { lock: t.LOCK.UPDATE, transaction: t });
    if (!lot || !LOT_TYPES.includes(lot.type)) return { reversed: 0, spent: 0 };
    const idempotencyKey = keys.reverse(lot.id);
    const spentMinor = toMinor(lot.amount) - toMinor(lot.remainingAmount);
    if (await Entry.findOne({ where: { idempotencyKey }, transaction: t })) {
      return { reversed: 0, spent: fromMinor(spentMinor) };
    }
    const leftMinor = toMinor(lot.remainingAmount);
    await Entry.create({
      customerId: lot.customerId,
      type: 'REVERSE',
      status: 'POSTED',
      amount: -fromMinor(leftMinor),
      currency: lot.currency,
      sourceEntryId: lot.id,
      idempotencyKey,
      description: description || 'Credit taken back',
      reason: reason || null,
      actorType: 'system',
    }, { transaction: t });
    await lot.update({ remainingAmount: 0 }, { transaction: t });
    return { reversed: fromMinor(leftMinor), spent: fromMinor(spentMinor) };
  }, transaction);
}

const isDiscountCredit = (e) => String(e?.idempotencyKey || '').startsWith('discount-credit-');

// ─── Spend on an invoice ────────────────────────────────────────────────────

/**
 * Hold up to `amount` of the customer's credit against a booking's unpaid invoice.
 * The hold is min(amount, credit available incl. this hold); an unchanged hold is kept as is,
 * a changed one is replaced. A paid (committed) spend is frozen and returned as is.
 * `currency` is the booking's (its zone's): only lots in it can pay the invoice.
 * @returns {number} the credit now held (in that currency)
 */
async function holdForBooking(params, transaction) {
  return hold({ ...params, purpose: INVOICE }, transaction);
}

/**
 * Hold credit for the booking payment (`amount` = minimum + service fee + tip): as much as the
 * customer has, leaving the card either nothing or at least what Stripe can charge. Same rules
 * as holdForBooking: call it again with a new amount and only the difference moves.
 * @returns {number} the credit now paying part of the booking payment
 */
async function holdPrepaidForBooking(params, transaction) {
  return hold({ ...params, purpose: PREPAID }, transaction);
}

async function hold({ customerId, bookingId, amount, currency: bookingCurrency, purpose }, transaction) {
  const currency = requireCurrencyCode(bookingCurrency, `holdForBooking(booking ${bookingId})`);
  const prepaid = purpose === PREPAID;
  const targetOf = (wantMinor, availableMinor) => (prepaid
    ? creditForPrepaidMinor(wantMinor, availableMinor, currency)
    : Math.min(wantMinor, availableMinor));
  return inTransaction(async (t) => {
    await lockCustomerLots(customerId, t);
    const committed = await Entry.findOne({ where: { bookingId, type: 'SPEND', purpose, status: 'COMMITTED' }, lock: t.LOCK.UPDATE, transaction: t });
    if (committed) return Math.abs(Number(committed.amount));

    const existing = await Entry.findOne({ where: { bookingId, type: 'SPEND', purpose, status: 'HELD' }, lock: t.LOCK.UPDATE, transaction: t });
    const existingMinor = existing ? toMinor(Math.abs(Number(existing.amount))) : 0;
    const wantMinor = Math.max(0, toMinor(amount));
    const live = customerId ? await lockLots(customerId, t, currency) : [];
    const targetMinor = customerId
      ? targetOf(wantMinor, live.reduce((s, l) => s + toMinor(l.remainingAmount), 0) + existingMinor)
      : 0;
    // Same hold as before: nothing moves (re-pricing used to release and re-hold every time).
    if (existing && existingMinor === targetMinor) return fromMinor(targetMinor);
    if (existing) await releaseEntry(existing, prepaid ? 'Booking payment changed' : 'Invoice re-priced', t);
    if (targetMinor <= 0) return 0;

    // Read again after the release above, which may have refilled them.
    const fresh = await lockLots(customerId, t, currency);
    const availableMinor = fresh.reduce((s, l) => s + toMinor(l.remainingAmount), 0);
    const takeMinor = targetOf(targetMinor, availableMinor);
    if (takeMinor <= 0) return 0;

    const entry = await Entry.create({
      customerId,
      type: 'SPEND',
      status: 'HELD',
      amount: -fromMinor(takeMinor),
      currency,
      bookingId,
      purpose,
      idempotencyKey: prepaid ? keys.prepaid(bookingId) : keys.spend(bookingId),
      description: prepaid ? `Used at booking on order #${bookingId}` : `Used on order #${bookingId}`,
      actorType: 'system',
    }, { transaction: t });
    await allocateFromLots(fresh, entry, takeMinor, t);
    return fromMinor(takeMinor);
  }, transaction);
}

async function releaseEntry(entry, reason, t) {
  await restoreAllocations(entry, t);
  await entry.update({
    status: 'RELEASED',
    reason: reason || 'Released',
    // Free the key so the booking can hold credit again later.
    idempotencyKey: entry.idempotencyKey ? `${entry.idempotencyKey}:released:${entry.id}` : null,
  }, { transaction: t });
}

/** The invoice no longer uses credit (cancelled, flag off, re-priced to 0): give it back. */
async function releaseForBooking(bookingId, reason, transaction) {
  if (!bookingId) return 0;
  return inTransaction(async (t) => {
    // Same lock order as holdForBooking: the customer's lots first, then the spend rows.
    const owners = await Entry.findAll({ where: { bookingId, type: 'SPEND', status: 'HELD' }, attributes: ['customerId'], transaction: t });
    for (const customerId of [...new Set(owners.map((o) => o.customerId))]) await lockCustomerLots(customerId, t);
    const held = await Entry.findAll({ where: { bookingId, type: 'SPEND', status: 'HELD' }, lock: t.LOCK.UPDATE, transaction: t });
    for (const e of held) await releaseEntry(e, reason || 'Booking cancelled', t);
    return held.length;
  }, transaction);
}

/** The invoice is paid: the held credit is spent for good. Idempotent. */
async function commitForBooking(bookingId, transaction) {
  if (!bookingId) return 0;
  const [count] = await Entry.update(
    { status: 'COMMITTED' },
    { where: { bookingId, type: 'SPEND', status: 'HELD' }, transaction }
  );
  return count;
}

/**
 * A cancelled order keeps a fee that the card payment did not fully cover: keep `keepAmount`
 * of the booking credit (spent for good) and give the rest back to the lots it came from.
 * Idempotent: once settled there is no HELD booking credit left.
 * @returns {{ kept: number, returned: number }}
 */
async function settlePrepaidOnCancel({ bookingId, keepAmount = 0, reason }, transaction) {
  if (!bookingId) return { kept: 0, returned: 0 };
  return inTransaction(async (t) => {
    const owner = await Entry.findOne({ where: { bookingId, type: 'SPEND', purpose: PREPAID, status: 'HELD' }, attributes: ['customerId'], transaction: t });
    if (!owner) return { kept: 0, returned: 0 };
    await lockCustomerLots(owner.customerId, t);
    const entry = await Entry.findOne({ where: { bookingId, type: 'SPEND', purpose: PREPAID, status: 'HELD' }, lock: t.LOCK.UPDATE, transaction: t });
    if (!entry) return { kept: 0, returned: 0 };
    const heldMinor = Math.abs(toMinor(entry.amount));
    const keptMinor = Math.min(heldMinor, Math.max(0, toMinor(keepAmount)));
    if (keptMinor <= 0) {
      await releaseEntry(entry, reason || 'Booking cancelled', t);
      return { kept: 0, returned: fromMinor(heldMinor) };
    }
    // Give back the credit that lasts longest first.
    let giveBack = heldMinor - keptMinor;
    const allocations = await Allocation.findAll({ where: { spendEntryId: entry.id }, order: [['id', 'DESC']], lock: t.LOCK.UPDATE, transaction: t });
    for (const a of allocations) {
      if (giveBack <= 0) break;
      const back = Math.min(giveBack, toMinor(a.amount));
      const lot = await Entry.findByPk(a.lotEntryId, { lock: t.LOCK.UPDATE, transaction: t });
      if (lot) await lot.update({ remainingAmount: fromMinor(toMinor(lot.remainingAmount) + back) }, { transaction: t });
      await a.update({ amount: fromMinor(toMinor(a.amount) - back) }, { transaction: t });
      giveBack -= back;
    }
    await entry.update({
      status: 'COMMITTED',
      amount: -fromMinor(keptMinor),
      description: `Fee kept from credit, order #${bookingId}`,
      reason: reason || 'Fee on a cancelled order',
    }, { transaction: t });
    return { kept: fromMinor(keptMinor), returned: fromMinor(heldMinor - keptMinor) };
  }, transaction);
}

/**
 * Items came off a paid invoice: it keeps `keepAmount` of its credit and the rest goes back to
 * the customer as a new credit lot (fresh expiry, like a refund restore), never to the card.
 * The spend's amount drops to what is kept, so the invoice discount and a later full refund
 * (restoreSpendForBooking) count only that. Only goes down; idempotent per amount kept.
 * @returns {{ kept: number, returned: number }}
 */
async function returnUnusedInvoiceCredit({ bookingId, keepAmount = 0, reason }, transaction) {
  if (!bookingId) return { kept: 0, returned: 0 };
  return inTransaction(async (t) => {
    const owner = await Entry.findOne({ where: { bookingId, type: 'SPEND', purpose: INVOICE, status: 'COMMITTED' }, attributes: ['customerId'], transaction: t });
    if (!owner) return { kept: 0, returned: 0 };
    await lockCustomerLots(owner.customerId, t);
    const entry = await Entry.findOne({ where: { bookingId, type: 'SPEND', purpose: INVOICE, status: 'COMMITTED' }, lock: t.LOCK.UPDATE, transaction: t });
    if (!entry) return { kept: 0, returned: 0 };
    const spentMinor = Math.abs(toMinor(entry.amount));
    const keptMinor = Math.min(spentMinor, Math.max(0, toMinor(keepAmount)));
    const backMinor = spentMinor - keptMinor;
    if (backMinor <= 0) return { kept: fromMinor(spentMinor), returned: 0 };

    // The spend's allocations shrink by what goes back (latest lots first); the money itself
    // comes back as a new lot, so credit that expired meanwhile is not revived.
    let left = backMinor;
    const allocations = await Allocation.findAll({ where: { spendEntryId: entry.id }, order: [['id', 'DESC']], lock: t.LOCK.UPDATE, transaction: t });
    for (const a of allocations) {
      if (left <= 0) break;
      const cut = Math.min(left, toMinor(a.amount));
      await a.update({ amount: fromMinor(toMinor(a.amount) - cut) }, { transaction: t });
      left -= cut;
    }
    await entry.update({ amount: -fromMinor(keptMinor) }, { transaction: t });
    await Entry.create({
      customerId: entry.customerId,
      type: 'RESTORE',
      status: 'POSTED',
      amount: fromMinor(backMinor),
      remainingAmount: fromMinor(backMinor),
      currency: entry.currency,
      expiresAt: expiresAtFrom(),
      bookingId,
      sourceEntryId: entry.id,
      idempotencyKey: keys.restorePart(entry.id, keptMinor),
      description: `Credit returned: items taken off order #${bookingId}`,
      reason: reason || 'Items removed from a paid order',
      actorType: 'system',
    }, { transaction: t });
    return { kept: fromMinor(keptMinor), returned: fromMinor(backMinor) };
  }, transaction);
}

// ─── Refunds ────────────────────────────────────────────────────────────────

/**
 * Full refund of an order that earned cashback: take back what is still unspent of that
 * cashback. A part already spent is not clawed back (the balance never goes negative).
 */
async function reverseCashbackForBooking(bookingId, reason, transaction) {
  if (!bookingId) return 0;
  return inTransaction(async (t) => {
    // Cashback lots and unused-discount credit of this order.
    const lots = (await Entry.findAll({ where: { bookingId, type: ['EARN', 'ADJUST'] }, lock: t.LOCK.UPDATE, transaction: t }))
      .filter((lot) => lot.type === 'EARN' || isDiscountCredit(lot));
    let reversedMinor = 0;
    for (const lot of lots) {
      const idempotencyKey = keys.reverse(lot.id);
      if (await Entry.findOne({ where: { idempotencyKey }, transaction: t })) continue;
      const leftMinor = toMinor(lot.remainingAmount);
      await Entry.create({
        customerId: lot.customerId,
        type: 'REVERSE',
        status: 'POSTED',
        amount: -fromMinor(leftMinor),
        currency: lot.currency,
        bookingId,
        promotionId: lot.promotionId,
        sourceEntryId: lot.id,
        idempotencyKey,
        description: isDiscountCredit(lot)
          ? `Discount credit from order #${bookingId} taken back (order refunded)`
          : `Cashback from order #${bookingId} taken back (order refunded)`,
        reason: reason || 'Booking refunded',
        actorType: 'system',
      }, { transaction: t });
      await lot.update({ remainingAmount: 0 }, { transaction: t });
      reversedMinor += leftMinor;
    }
    return fromMinor(reversedMinor);
  }, transaction);
}

/** Full refund of an order paid partly with credit: give that credit back as a new lot. */
async function restoreSpendForBooking(bookingId, reason, transaction) {
  if (!bookingId) return 0;
  return inTransaction(async (t) => {
    const spends = await Entry.findAll({ where: { bookingId, type: 'SPEND', status: 'COMMITTED' }, lock: t.LOCK.UPDATE, transaction: t });
    let restoredMinor = 0;
    for (const s of spends) {
      const idempotencyKey = keys.restore(s.id);
      if (await Entry.findOne({ where: { idempotencyKey }, transaction: t })) continue;
      const amountMinor = Math.abs(toMinor(s.amount));
      if (amountMinor <= 0) continue; // all of it was already given back
      await Entry.create({
        customerId: s.customerId,
        type: 'RESTORE',
        status: 'POSTED',
        amount: fromMinor(amountMinor),
        remainingAmount: fromMinor(amountMinor),
        currency: s.currency,
        expiresAt: expiresAtFrom(),
        bookingId,
        sourceEntryId: s.id,
        idempotencyKey,
        description: `Credit returned from refunded order #${bookingId}`,
        reason: reason || 'Booking refunded',
        actorType: 'system',
      }, { transaction: t });
      restoredMinor += amountMinor;
    }
    return fromMinor(restoredMinor);
  }, transaction);
}

// ─── Expiry ─────────────────────────────────────────────────────────────────

/** Expire the unspent part of lots past their expiry date. Idempotent per lot. */
async function expireLots({ now = new Date(), limit = 500 } = {}) {
  const due = await Entry.findAll({
    where: { type: LOT_TYPES, remainingAmount: { [Op.gt]: 0 }, expiresAt: { [Op.lte]: now } },
    attributes: ['id'],
    limit,
  });
  let expired = 0;
  for (const { id } of due) {
    try {
      await sequelize.transaction(async (t) => {
        const lot = await Entry.findByPk(id, { lock: t.LOCK.UPDATE, transaction: t });
        const leftMinor = toMinor(lot?.remainingAmount);
        if (!lot || leftMinor <= 0) return;
        const idempotencyKey = keys.expire(lot.id);
        if (await Entry.findOne({ where: { idempotencyKey }, transaction: t })) return;
        await Entry.create({
          customerId: lot.customerId,
          type: 'EXPIRE',
          status: 'POSTED',
          amount: -fromMinor(leftMinor),
          currency: lot.currency,
          sourceEntryId: lot.id,
          bookingId: lot.bookingId,
          idempotencyKey,
          description: 'Credit expired',
          actorType: 'system',
        }, { transaction: t });
        await lot.update({ remainingAmount: 0 }, { transaction: t });
        expired++;
      });
    } catch (err) {
      console.warn(`[customerCredit] expire lot ${id} failed:`, err.message);
    }
  }
  return expired;
}

// ─── Admin ──────────────────────────────────────────────────────────────────

/** Most credit support can add or remove in one adjustment, in the credit's currency. */
const MAX_ADJUST_MINOR = 100000;

/**
 * Admin adds (+) or removes (−) credit, with a reason, in the customer's credit currency
 * (customerCreditCurrency). Removing never takes more than the customer has in it.
 * Optional idempotencyKey makes a retried request safe.
 */
async function adjust({ customerId, amount, reason, actorId = null, idempotencyKey = null }, transaction) {
  if (!Number.isFinite(Number(amount))) throw new ValidationError('Amount must be a number');
  const amountMinor = toMinor(amount);
  const why = String(reason || '').trim().slice(0, 500);
  if (!customerId) throw new ValidationError('customerId is required');
  if (!amountMinor) throw new ValidationError('Amount must not be zero');
  if (!why) throw new ValidationError('A reason is required');
  const code = await customerCreditCurrency(customerId, transaction);
  if (!code) {
    throw new ValidationError(
      "This customer has no credit and no default address in a zone yet, so the credit's currency is unknown. Add an address first."
    );
  }
  const { currencySymbol } = await currencyOfCode(code);
  if (Math.abs(amountMinor) > MAX_ADJUST_MINOR) {
    throw new ValidationError(`Amount must be ${currencySymbol}${fromMinor(MAX_ADJUST_MINOR).toLocaleString('en-GB')} or less`);
  }
  return inTransaction(async (t) => {
    if (idempotencyKey) {
      const existing = await Entry.findOne({ where: { idempotencyKey }, transaction: t });
      if (existing) return existing;
    }
    if (amountMinor > 0) {
      return Entry.create({
        customerId,
        type: 'ADJUST',
        status: 'POSTED',
        amount: fromMinor(amountMinor),
        remainingAmount: fromMinor(amountMinor),
        currency: code,
        expiresAt: expiresAtFrom(),
        idempotencyKey,
        description: 'Credit added by support',
        reason: why,
        actorId,
        actorType: 'admin',
      }, { transaction: t });
    }
    const lots = await lockLots(customerId, t, code);
    const availableMinor = lots.reduce((s, l) => s + toMinor(l.remainingAmount), 0);
    if (-amountMinor > availableMinor) {
      throw new ValidationError(`The customer only has ${currencySymbol}${fromMinor(availableMinor).toFixed(2)} credit to remove`);
    }
    const entry = await Entry.create({
      customerId,
      type: 'ADJUST',
      status: 'POSTED',
      amount: fromMinor(amountMinor),
      currency: code,
      idempotencyKey,
      description: 'Credit removed by support',
      reason: why,
      actorId,
      actorType: 'admin',
    }, { transaction: t });
    await allocateFromLots(lots, entry, -amountMinor, t);
    return entry;
  }, transaction);
}

module.exports = {
  LOT_TYPES,
  keys,
  expiryDays,
  getBalance,
  availableIn,
  customerCreditCurrency,
  getHistory,
  spentOnBooking,
  prepaidOnBooking,
  returnableOnBooking,
  earnCashback,
  creditUnusedDiscount,
  earnReferralReward,
  reverseLot,
  holdForBooking,
  holdPrepaidForBooking,
  settlePrepaidOnCancel,
  releaseForBooking,
  commitForBooking,
  reverseCashbackForBooking,
  restoreSpendForBooking,
  returnUnusedInvoiceCredit,
  expireLots,
  adjust,
};
