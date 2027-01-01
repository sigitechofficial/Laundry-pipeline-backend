'use strict';

/**
 * "Give compensation" from a support ticket (admin panel). Rules and money flow:
 * supportCompensationRules.js. This file only wires the existing services together:
 *
 *   refund_card / refund_cash  services/Admin/adminRefundService (issueRefund) — no new Stripe code
 *   credit                     services/promotions/customerCreditService (adjust)
 *   coupon                     services/Admin/promotionAdminService (createPromotion + publish),
 *                              a customer_bound coupon code; shop share via supportCouponShare
 *   shop share / shop_credit   services/Agent/agentSettlementService (adminRecordAdjustment)
 *
 * Every compensation is a support_ticket_compensations row (audit) and a ticket event.
 * Double clicks: an Idempotency-Key (or requestId) is unique per row; without one, the same
 * compensation on the same ticket within 60 seconds is refused.
 */

const { Op } = require('sequelize');
const models = require('../../models');
const { ValidationError, ConflictError } = require('../../middlewares/universalErrorHandler');
const tickets = require('./supportTicketService');
const rules = require('./supportCompensationRules');
const couponShare = require('./supportCouponShare');
const catalog = require('./supportCatalog');
const { CHANNEL } = catalog;

const { supportTicketCompensation: Comp, supportTicketMessage, supportTicket, booking, users } = models;

const DEDUPE_SECONDS = 60;
const money = (n) => Math.round((Number(n) || 0) * 100) / 100;

// ─── context ────────────────────────────────────────────────────────────────

async function symbolOf(code) {
  if (!code) return '';
  const { currencyOfCode } = require('../../utils/resolveDisplayCurrency');
  return (await currencyOfCode(code)).currencySymbol || code;
}

async function walletNet(shopUserId) {
  const { getWalletSummary } = require('../Agent/agentWalletService');
  const s = await getWalletSummary(shopUserId);
  return { net: money(s.platformOwesAgent - s.cashDueToPlatform), currency: s.currency || null };
}

/** The customer's zone for a coupon: the ticket's, else their default address's. */
async function customerZoneId(ticket) {
  if (ticket.zoneId) return ticket.zoneId;
  const address = await models.addressDb.findOne({
    where: { userId: ticket.customerId, isDefault: true },
    attributes: ['zoneId'],
    order: [['id', 'DESC']],
  });
  return address?.zoneId || null;
}

async function ticketContext(authz, ticketId) {
  const t = await tickets.adminTicketRow(authz, ticketId);
  const b = t.bookingId
    ? await booking.findByPk(t.bookingId, { attributes: ['id', 'orderTrackId', 'customerId', 'laundryShopId', 'zoneId', 'bookingStatusId'] })
    : null;
  const { resolveShopOwnerUserId } = require('../Agent/agentWalletService');
  const orderShopUserId = b?.laundryShopId ? await resolveShopOwnerUserId(b.laundryShopId) : null;
  const shopUserId = orderShopUserId || t.shopUserId || null;
  // A shop's own ticket is never shown to the customer, so nothing is given to them from it.
  const customerId = t.raisedBy === 'shop' ? null : t.customerId || null;
  const customer = customerId ? await users.findByPk(customerId, { attributes: ['id', 'firstName', 'lastName', 'email'] }) : null;
  const shopName = shopUserId
    ? (b?.laundryShopId ? await tickets.shopNameFor(b.laundryShopId) : null) || (await tickets.shopNameForOwner(shopUserId))
    : null;
  return { t, b, shopUserId, customer, shopName };
}

/** What the dialog needs: who can get what, refundable amounts, currencies, a code. */
async function options(authz, ticketId) {
  const { t, b, shopUserId, customer, shopName } = await ticketContext(authz, ticketId);
  const out = {
    ticketId: t.id,
    ticketNumber: t.ticketNumber,
    customer: customer ? { id: customer.id, name: tickets.fullName(customer) || `Customer ${customer.id}` } : null,
    shop: null,
    order: null,
    credit: null,
    coupon: null,
    suggestedCouponCode: await suggestFreeCode(),
  };
  if (shopUserId) {
    let wallet = null;
    try {
      wallet = await walletNet(shopUserId);
    } catch (_) {
      wallet = null;
    }
    out.shop = { userId: shopUserId, name: shopName || `Shop ${shopUserId}`, currency: wallet?.currency || null, netPosition: wallet?.net ?? null };
  }
  if (b && customer) {
    try {
      const { buildRefundPreview } = require('../Admin/adminRefundService');
      const p = await buildRefundPreview(b.id);
      const card = money(p.charges.reduce((s, c) => s + (c.channel === 'card' ? c.refundable : 0), 0));
      out.order = {
        bookingId: b.id,
        orderTrackId: b.orderTrackId,
        currency: p.currency,
        currencySymbol: p.currencySymbol,
        paymentChannel: p.paymentChannel,
        refundable: { card, cash: money(p.cash.refundable), total: money(p.refundableNow) },
        alreadyRefunded: money(p.alreadyRefunded),
        eligible: Boolean(p.eligible),
        message: p.eligibilityMessage,
        // Why only the full amount may go back now; null when a part may.
        partialBlockedReason: p.partialBlockedReason,
      };
    } catch (err) {
      out.order = { bookingId: b.id, orderTrackId: b.orderTrackId, eligible: false, message: err.message, refundable: { card: 0, cash: 0, total: 0 } };
    }
  }
  if (customer) {
    const credit = require('../promotions/customerCreditService');
    const code = await credit.customerCreditCurrency(customer.id);
    out.credit = { currency: code, currencySymbol: await symbolOf(code) };
    const zoneId = await customerZoneId(t);
    if (zoneId) {
      const { zoneCurrencyCode } = require('../../utils/zoneCurrency');
      const cc = await zoneCurrencyCode(zoneId);
      out.coupon = { zoneId, currency: cc || null, currencySymbol: await symbolOf(cc) };
    }
  }
  return out;
}

async function suggestFreeCode() {
  for (let i = 0; i < 10; i += 1) {
    const code = rules.suggestCouponCode();
    // eslint-disable-next-line no-await-in-loop
    const taken = await models.couponCode.count({ where: { code, releasedAt: null } });
    if (!taken) return code;
  }
  return rules.suggestCouponCode();
}

// ─── preview ────────────────────────────────────────────────────────────────

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

function validated(ctx, body) {
  return rules.validateRequest(body, {
    hasCustomer: Boolean(ctx.customer),
    // A private staff ticket is hidden from the shop, so nothing on it may reach (or tell) the owner.
    hasShop: Boolean(ctx.shopUserId) && !catalog.PRIVATE_STAFF_CODES.includes(ctx.t.categoryCode),
    hasOrder: Boolean(ctx.b),
    today: todayUtc(),
  });
}

/** Refund preview from the existing service, checked against the chosen channel. */
async function refundPlan(ctx, req) {
  const { buildRefundPreview } = require('../Admin/adminRefundService');
  const p = await buildRefundPreview(ctx.b.id, req.amount);
  if (!p.eligible) throw new ValidationError(p.eligibilityMessage || 'Nothing can be refunded on this order');
  if (p.mode === 'partial' && p.partialBlockedReason) throw new ValidationError(p.partialBlockedReason);
  const card = money(p.impact.customerReceives.cardViaStripe);
  const cash = money(p.impact.customerReceives.cashManual);
  if (req.kind === rules.KIND.REFUND_CARD && cash > 0) {
    throw new ValidationError(`Only ${p.currencySymbol}${card.toFixed(2)} can go back to the card on this order; the rest was paid in cash. Choose Cash refund for that part.`);
  }
  if (req.kind === rules.KIND.REFUND_CASH && card > 0) {
    throw new ValidationError('This order was paid by card: refund it to the card first. A cash refund is only for cash the shop collected.');
  }
  // What the refund service itself takes from the shop: commission (+ extra tip) clawback.
  const serviceShopCost = money(p.impact.agent.commissionClawback + p.impact.agent.extraTipClawback);
  return { preview: p, card, cash, serviceShopCost };
}

async function assertShopCurrency(ctx, currency, shopPart) {
  if (!(shopPart > 0) || !ctx.shopUserId) return;
  const { currency: shopCurrency } = await walletNet(ctx.shopUserId);
  if (shopCurrency && currency && shopCurrency !== currency) {
    throw new ValidationError(`The shop's earnings are in ${shopCurrency}, this is in ${currency}, so the shop cannot pay a share of it. Choose Admin/platform.`);
  }
}

async function buildPlan(ctx, body) {
  const req = validated(ctx, body);
  const plan = { request: req, currency: null, currencySymbol: '', refund: null, flow: null, shop: null };
  if (rules.REFUND_KINDS.includes(req.kind)) {
    const r = await refundPlan(ctx, req);
    plan.currency = r.preview.currency;
    plan.currencySymbol = r.preview.currencySymbol;
    plan.refund = {
      cardViaStripe: r.card,
      cashManual: r.cash,
      refundableNow: money(r.preview.refundableNow),
      refundServiceShopCost: r.serviceShopCost,
      commissionClawback: money(r.preview.impact.agent.commissionClawback),
      extraTipClawback: money(r.preview.impact.agent.extraTipClawback),
      cashCollectedReversal: money(r.preview.impact.agent.cashCollectedReversal),
    };
    plan.flow = rules.moneyFlow({ kind: req.kind, amount: req.amount, shopShare: req.shopShare, refundShopCost: r.serviceShopCost });
    // Cash: the shop hands the cash back and its ledger gets that back (cash_refunded), so
    // its net position moves by cash − its share; its real cost is still its share.
    plan.flow.shopHandsBackCash = r.cash;
    plan.flow.shopWalletChange = money(r.cash - req.shopShare);
  } else if (req.kind === rules.KIND.CREDIT) {
    const credit = require('../promotions/customerCreditService');
    plan.currency = await credit.customerCreditCurrency(ctx.customer.id);
    if (!plan.currency) throw new ValidationError("This customer has no address in a zone yet, so the credit's currency is unknown.");
    plan.flow = rules.moneyFlow({ kind: req.kind, amount: req.amount, shopShare: req.shopShare });
  } else if (req.kind === rules.KIND.COUPON) {
    const zoneId = await customerZoneId(ctx.t);
    if (!zoneId) throw new ValidationError("This customer has no zone yet, so the coupon's zone and currency are unknown.");
    const { zoneCurrencyCode } = require('../../utils/zoneCurrency');
    plan.currency = (await zoneCurrencyCode(zoneId)) || null;
    plan.zoneId = zoneId;
    plan.flow = rules.moneyFlow({ kind: req.kind });
    const taken = await models.couponCode.count({ where: { code: req.coupon.code, releasedAt: null } });
    const legacy = models.coupon ? await models.coupon.count({ where: { code: req.coupon.code } }).catch(() => 0) : 0;
    if (taken || legacy) throw new ValidationError(`The code ${req.coupon.code} is already used. Press Generate for a new one.`);
  } else if (req.kind === rules.KIND.SHOP_CREDIT) {
    const { currency } = await walletNet(ctx.shopUserId);
    plan.currency = currency;
    plan.flow = rules.moneyFlow({ kind: req.kind, amount: req.amount });
  }
  if (!plan.currencySymbol) plan.currencySymbol = await symbolOf(plan.currency);
  const shopPart = req.kind === rules.KIND.COUPON ? (req.shopSharePercent > 0 ? 1 : 0) : req.shopShare;
  await assertShopCurrency(ctx, plan.currency, shopPart);
  if (ctx.shopUserId) {
    try {
      const w = await walletNet(ctx.shopUserId);
      const change = plan.flow.shopWalletChange || 0;
      plan.shop = { userId: ctx.shopUserId, name: ctx.shopName, netBefore: w.net, netAfter: money(w.net + change), currency: w.currency };
    } catch (_) {
      plan.shop = { userId: ctx.shopUserId, name: ctx.shopName, netBefore: null, netAfter: null };
    }
  }
  return plan;
}

async function preview(authz, ticketId, body) {
  const ctx = await ticketContext(authz, ticketId);
  const plan = await buildPlan(ctx, body);
  return { ...plan, message: messageFor(plan, ctx) };
}

function messageFor(plan, ctx) {
  return rules.recipientMessage({
    kind: plan.request.kind,
    amount: plan.request.amount,
    symbol: plan.currencySymbol || '',
    coupon: plan.request.coupon,
    orderNumber: ctx.b?.orderTrackId || null,
  });
}

// ─── give ───────────────────────────────────────────────────────────────────

async function recordShopAdjustment(ctx, { amount, direction, note, adminId }) {
  const { adminRecordAdjustment } = require('../Agent/agentSettlementService');
  const r = await adminRecordAdjustment(ctx.shopUserId, { amount, direction, note, adminUserId: adminId });
  return r.adjustmentId;
}

function shopNote(ctx, comp, what) {
  return `Support ticket ${ctx.t.ticketNumber}: ${what} [compensation #${comp.id}]`.slice(0, 480);
}

async function replay(key) {
  if (!key) return null;
  return Comp.findOne({ where: { idempotencyKey: key } });
}

/**
 * Give compensation. Returns { compensation, replay, ticket }.
 * idempotencyKey: from the Idempotency-Key header or body.requestId.
 */
async function give(authz, admin, ticketId, body = {}, idempotencyKey = null) {
  const key = idempotencyKey ? `t${toInt(ticketId)}-${String(idempotencyKey).trim().slice(0, 100)}` : null;
  const prior = await replay(key);
  if (prior) return { compensation: compJson(prior), replay: true };

  const ctx = await ticketContext(authz, ticketId);
  if (ctx.t.status === 'closed') throw new ConflictError('This ticket is closed. Reopen it first.');
  const plan = await buildPlan(ctx, body);
  const req = plan.request;

  // No key: the same thing on the same ticket a moment ago is a double click.
  if (!key) {
    const recent = await Comp.count({
      where: {
        ticketId: ctx.t.id,
        kind: req.kind,
        recipientType: req.recipient,
        amount: req.amount == null ? null : req.amount,
        status: { [Op.ne]: 'failed' },
        createdAt: { [Op.gte]: new Date(Date.now() - DEDUPE_SECONDS * 1000) },
      },
    });
    if (recent) throw new ConflictError('The same compensation was just given on this ticket. Refresh the page before giving it again.');
  }

  const recipientId = req.recipient === 'customer' ? ctx.customer.id : ctx.shopUserId;
  let comp;
  try {
    comp = await Comp.create({
      ticketId: ctx.t.id,
      recipientType: req.recipient,
      recipientId,
      kind: req.kind,
      amount: req.amount,
      currency: plan.currency,
      payer: req.payer,
      shopShare: req.kind === rules.KIND.COUPON ? 0 : req.shopShare || 0,
      platformShare: req.kind === rules.KIND.COUPON ? 0 : req.platformShare || 0,
      shopSharePercent: req.kind === rules.KIND.COUPON ? req.shopSharePercent : null,
      shopUserId: ctx.shopUserId,
      bookingId: ctx.b?.id || null,
      couponCode: req.coupon?.code || null,
      details: JSON.stringify({ coupon: req.coupon || null, flow: plan.flow, refund: plan.refund, shopNetBefore: plan.shop?.netBefore ?? null }),
      note: req.note,
      adminId: admin.id,
      adminName: admin.name,
      status: 'pending',
      idempotencyKey: key,
    });
  } catch (err) {
    if (err?.name === 'SequelizeUniqueConstraintError' && key) {
      const again = await replay(key);
      if (again) return { compensation: compJson(again), replay: true };
    }
    throw err;
  }

  const patch = {};
  const steps = [];
  try {
    if (req.kind === rules.KIND.CREDIT) {
      const credit = require('../promotions/customerCreditService');
      const entry = await credit.adjust({
        customerId: ctx.customer.id,
        amount: req.amount,
        reason: `Support ticket ${ctx.t.ticketNumber}: ${req.note}`,
        actorId: admin.id,
        idempotencyKey: `support-comp-${comp.id}`,
      });
      patch.creditEntryId = entry.id;
      steps.push('credit');
      if (req.shopShare > 0) {
        patch.settlementAdjustmentId = await recordShopAdjustment(ctx, {
          amount: req.shopShare,
          direction: 'debit',
          note: shopNote(ctx, comp, `shop pays ${plan.currencySymbol}${req.shopShare.toFixed(2)} of ${plan.currencySymbol}${req.amount.toFixed(2)} credit given to the customer`),
          adminId: admin.id,
        });
      }
    } else if (rules.REFUND_KINDS.includes(req.kind)) {
      const wallet = require('../Agent/agentWalletService');
      const refundSvc = require('../Admin/adminRefundService');
      const shopHeld = async () =>
        ctx.shopUserId ? money((await wallet.getNetCommissionForBooking(ctx.b.id)) + (await wallet.getNetExtraTipForBooking(ctx.b.id))) : 0;
      const before = await shopHeld();
      const r = await refundSvc.issueRefund(
        ctx.b.id,
        { amount: req.amount, reason: `Support ticket ${ctx.t.ticketNumber}`, note: req.note, idempotencyKey: `support-comp-${comp.id}` },
        admin.id
      );
      patch.refundId = r.refund?.id || null;
      steps.push('refund');
      // What the refund service actually took from the shop; balance it to the admin's split.
      const taken = money(before - (await shopHeld()) + Number(r.policyFeeClawback || 0));
      const flow = rules.moneyFlow({ kind: req.kind, amount: req.amount, shopShare: req.shopShare, refundShopCost: taken });
      patch.details = JSON.stringify({ ...comp.detailsJson, refundServiceShopCost: taken, flow });
      if (flow.balancing && ctx.shopUserId) {
        patch.settlementAdjustmentId = await recordShopAdjustment(ctx, {
          amount: flow.balancing.amount,
          direction: flow.balancing.type,
          note: shopNote(
            ctx,
            comp,
            flow.balancing.type === 'debit'
              ? `refund ${plan.currencySymbol}${req.amount.toFixed(2)}: shop pays ${plan.currencySymbol}${req.shopShare.toFixed(2)}; ${plan.currencySymbol}${taken.toFixed(2)} commission already taken back, ${plan.currencySymbol}${flow.balancing.amount.toFixed(2)} more`
              : `refund ${plan.currencySymbol}${req.amount.toFixed(2)}: shop pays ${plan.currencySymbol}${req.shopShare.toFixed(2)}; ${plan.currencySymbol}${taken.toFixed(2)} commission was taken back, ${plan.currencySymbol}${flow.balancing.amount.toFixed(2)} given back (platform pays it)`
          ),
          adminId: admin.id,
        });
      }
    } else if (req.kind === rules.KIND.COUPON) {
      const promo = await createCoupon(ctx, plan, comp, admin);
      patch.promotionId = promo.promotionId;
      patch.couponCodeId = promo.couponCodeId;
      steps.push('coupon');
    } else if (req.kind === rules.KIND.SHOP_CREDIT) {
      patch.settlementAdjustmentId = await recordShopAdjustment(ctx, {
        amount: req.amount,
        direction: 'credit',
        note: shopNote(ctx, comp, `compensation to the shop, ${plan.currencySymbol}${req.amount.toFixed(2)}: ${req.note}`),
        adminId: admin.id,
      });
      steps.push('shop_credit');
    }
    patch.status = 'done';
  } catch (err) {
    patch.status = steps.length ? 'partial' : 'failed';
    patch.error = String(err?.message || err).slice(0, 500);
    await comp.update(patch);
    if (patch.status === 'partial') {
      await tickets.logEvent(ctx.t.id, 'compensation', { type: 'admin', id: admin.id, name: admin.name }, {
        to: `${rules.KIND_LABELS[req.kind]} (partly)`,
        note: `#${comp.id} ${patch.error}`,
      });
      throw new ValidationError(
        `${rules.KIND_LABELS[req.kind]} was given, but the shop's share could not be recorded: ${patch.error}. Record it on the shop's settlement page.`
      );
    }
    throw err;
  }
  await comp.update(patch);
  await afterGiven(ctx, comp, plan, admin);
  return { compensation: compJson(comp), replay: false };
}

const toInt = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : 0;
};

/** Promotion (coupon required, private, this zone) + a code bound to this customer. */
async function createCoupon(ctx, plan, comp, admin) {
  const promos = require('../Admin/promotionAdminService');
  const c = plan.request.coupon;
  const percent = c.discountType === 'percent';
  const who =
    plan.request.payer === 'platform'
      ? 'platform pays'
      : plan.request.payer === 'shop'
        ? `shop ${ctx.shopName || ctx.shopUserId} pays 100%`
        : `shop ${ctx.shopName || ctx.shopUserId} pays ${plan.request.shopSharePercent}%`;
  const payload = {
    name: `Support ${ctx.t.ticketNumber} · ${c.code}`,
    description: `Compensation coupon from support ticket ${ctx.t.ticketNumber}`,
    internalNotes: `Support ticket ${ctx.t.ticketNumber} (compensation #${comp.id}); ${who}. ${plan.request.note}`.slice(0, 1000),
    benefitType: percent ? 'percentage_discount' : 'fixed_amount_discount',
    discountMode: percent ? 'percent' : 'amount',
    discountValue: c.value,
    maxDiscountCap: percent ? c.maxDiscount : null,
    minSubtotal: c.minOrder,
    currency: plan.currency,
    targetType: 'basket',
    zoneScopeMode: 'selected',
    zoneIds: [plan.zoneId],
    activationType: 'coupon_required',
    visibility: 'private_code',
    stackable: false,
    perCustomerLimit: c.maxOrders,
    globalUsageLimit: c.maxUses,
    endDate: c.expiresOn || null,
    couponCodes: [
      { code: c.code, codeType: 'customer_bound', customerId: ctx.customer.id, usageLimit: c.maxUses, perCustomerLimit: c.maxOrders },
    ],
  };
  const created = await promos.createPromotion(payload, admin.id, null);
  await promos.publishPromotion(created.id, admin.id, `Support ticket ${ctx.t.ticketNumber}`, null);
  const code = await models.couponCode.findOne({ where: { promotionId: created.id, code: c.code } });
  return { promotionId: created.id, couponCodeId: code?.id || null };
}

/** Chat message + push + email to the recipient, and the ticket event. Never blocks. */
async function afterGiven(ctx, comp, plan, admin) {
  const req = plan.request;
  const actor = { type: 'admin', id: admin.id, name: admin.name };
  const text = messageFor(plan, ctx);
  const amountText = req.amount != null ? `${plan.currencySymbol}${Number(req.amount).toFixed(2)}` : `${req.coupon.value}%`;
  const payerText =
    req.kind === rules.KIND.COUPON
      ? req.shopSharePercent > 0
        ? `shop pays ${req.shopSharePercent}% of each discount`
        : 'platform pays'
      : req.recipient === 'shop'
        ? 'platform pays'
        : `shop ${plan.currencySymbol}${Number(req.shopShare).toFixed(2)} · platform ${plan.currencySymbol}${Number(req.platformShare).toFixed(2)}`;
  const channel = req.recipient === 'shop' ? CHANNEL.SHOP : CHANNEL.CUSTOMER;
  const forDriverTicket = channel === CHANNEL.SHOP && ctx.t.raisedBy === 'shop' && ctx.t.raisedByRole === 'driver';
  await models.sequelize.transaction(async (transaction) => {
    await supportTicketMessage.create(
      // isAuto on a driver's ticket: money for the shop, left out of the driver's view (getShopTicket).
      { ticketId: ctx.t.id, channel, senderType: 'admin', senderId: admin.id, senderName: admin.name, body: text, isAuto: forDriverTicket },
      { transaction }
    );
    const { literal } = require('sequelize');
    const patch = { lastMessageAt: new Date() };
    if (channel === CHANNEL.CUSTOMER) patch.customerUnread = literal('customerUnread + 1');
    else if (!forDriverTicket) patch.shopUnread = literal('shopUnread + 1');
    if (!ctx.t.assignedAdminId) patch.assignedAdminId = admin.id;
    if (channel === CHANNEL.CUSTOMER && !ctx.t.firstRespondedAt) patch.firstRespondedAt = new Date();
    // Telling the customer what they get is an answer to them.
    if (channel === CHANNEL.CUSTOMER) patch.awaitingReplySince = null;
    await supportTicket.update(patch, { where: { id: ctx.t.id }, transaction });
    await tickets.logEvent(
      ctx.t.id,
      'compensation',
      actor,
      { to: `${rules.KIND_LABELS[req.kind]} ${amountText}${req.coupon ? ` (${req.coupon.code})` : ''}`, note: `#${comp.id} · ${payerText} · ${req.note}` },
      transaction
    );
  });
  const data = { ticketId: String(ctx.t.id), audience: req.recipient === 'shop' ? 'shop' : 'customer' };
  if (req.recipient === 'shop') {
    tickets.pushTo(ctx.shopUserId, `Update on ${ctx.t.ticketNumber}`, text.slice(0, 140), data);
    return;
  }
  // The refund service already sends its own "Refund issued" push.
  if (!rules.REFUND_KINDS.includes(req.kind)) {
    tickets.pushTo(ctx.customer.id, `Update on ${ctx.t.ticketNumber}`, text.slice(0, 140), data);
  }
  tickets.emailCustomer(ctx.t, ctx.customer, 'compensation', { message: text });
}

// ─── list ───────────────────────────────────────────────────────────────────

function compJson(c, extra = {}) {
  const d = c.detailsJson || {};
  return {
    id: c.id,
    kind: c.kind,
    kindLabel: rules.KIND_LABELS[c.kind] || c.kind,
    recipientType: c.recipientType,
    recipientId: c.recipientId,
    amount: c.amount != null ? Number(c.amount) : null,
    currency: c.currency,
    payer: c.payer,
    shopShare: Number(c.shopShare) || 0,
    platformShare: Number(c.platformShare) || 0,
    shopSharePercent: c.shopSharePercent != null ? Number(c.shopSharePercent) : null,
    shopUserId: c.shopUserId,
    bookingId: c.bookingId,
    couponCode: c.couponCode,
    coupon: d.coupon || null,
    promotionId: c.promotionId,
    couponCodeId: c.couponCodeId,
    refundId: c.refundId,
    creditEntryId: c.creditEntryId,
    settlementAdjustmentId: c.settlementAdjustmentId,
    refundServiceShopCost: d.refundServiceShopCost ?? null,
    balancing: d.flow?.balancing || null,
    note: c.note,
    adminId: c.adminId,
    adminName: c.adminName,
    status: c.status,
    error: c.error,
    createdAt: c.createdAt,
    ...extra,
  };
}

/** Everything given on a ticket, with totals (coupons: what they cost so far). */
async function forTicket(ticket) {
  const rows = await Comp.findAll({ where: { ticketId: ticket.id }, order: [['id', 'ASC']] });
  const list = [];
  for (const c of rows) {
    const extra = {};
    if (c.kind === rules.KIND.COUPON && c.couponCodeId) {
      const [[used]] = await models.sequelize.query(
        "SELECT COUNT(*) AS n, COALESCE(SUM(discountAmount), 0) AS discount FROM promotion_redemptions WHERE couponCodeId = :id AND status = 'COMMITTED'",
        { replacements: { id: c.couponCodeId } }
      );
      extra.couponUses = Number(used?.n) || 0;
      extra.couponDiscountSoFar = money(used?.discount);
      // eslint-disable-next-line no-await-in-loop
      extra.couponShopCostSoFar = await couponShare.shopCostSoFar(c, ticket.ticketNumber);
    }
    list.push(compJson(c, extra));
  }
  const names = new Map();
  const nameOf = async (c) => {
    const k = `${c.recipientType}-${c.recipientId}`;
    if (!names.has(k)) {
      if (c.recipientType === 'shop') names.set(k, (await tickets.shopNameForOwner(c.recipientId)) || `Shop ${c.recipientId}`);
      else {
        const u = await users.findByPk(c.recipientId, { attributes: ['firstName', 'lastName'] });
        names.set(k, tickets.fullName(u) || `Customer ${c.recipientId}`);
      }
    }
    return names.get(k);
  };
  for (const c of list) c.recipientName = c.recipientId ? await nameOf(c) : null;
  return { items: list, totals: rules.totalsOf(list) };
}

module.exports = { options, preview, give, forTicket, suggestFreeCode, ticketContext };
