'use strict';

const {
  booking,
  billingDetails,
  invoicePaymentAttempt,
  tip,
  wallet,
  bookingRefund,
  bookingHistory,
  users,
  stripeFee,
} = require('../../models');
const { sendNotification } = require('../../utils/notification');
const {
  ValidationError,
  NotFoundError,
} = require('../../middlewares/universalErrorHandler');
const {
  refundPaymentIntent,
  getIntent,
  listPaymentIntentsForCustomer,
} = require('../../controllers/stripe');
const {
  summarizeTips,
  TIP_SOURCE,
} = require('../../utils/bookingTips');
const {
  classifyAgentEarningChannel,
  resolveShopOwnerUserId,
  getNetCommissionForBooking,
  getNetCashCollectedForBooking,
  getNetExtraTipForBooking,
  clawbackCommissionForRefund,
  reverseCashCollectedForRefund,
  clawbackExtraTipForRefund,
  getWalletSummary,
} = require('../Agent/agentWalletService');
const { REFUNDED } = require('../../constants/bookingStatusIds');
const { netAgentEarning } = require('../../utils/agentEarningNet');
const { zoneCurrency } = require('../../utils/zoneCurrency');
const { Op } = require('sequelize');
const { partialRefundBlockedReason } = require('../../utils/partialRefundGate');
const { isRepricedRefund, refundSplit, REFUND_ATTRIBUTES } = require('../../utils/refundKinds');

function money(n) {
  const v = parseFloat(n || 0);
  return parseFloat((Number.isFinite(v) ? v : 0).toFixed(2));
}

function centsToMajor(cents) {
  return money(Number(cents || 0) / 100);
}

async function loadBookingForRefund(bookingId) {
  const row = await booking.findByPk(bookingId, {
    attributes: [
      'id',
      'orderTrackId',
      'customerId',
      'laundryShopId',
      'zoneId',
      'bookingStatusId',
      'paymentIntentId',
      'pickupPaymentIntentId',
      'paymentConfirmed',
      'paymentType',
      'balancePaymentMethod',
      'balanceCollectedVia',
      'orderAmount',
      'subTotal',
      'invoiceStatus',
    ],
    include: [
      {
        model: billingDetails,
        as: 'billingDetail',
        required: false,
      },
      {
        model: tip,
        as: 'tips',
        required: false,
      },
      {
        model: invoicePaymentAttempt,
        as: 'invoicePaymentAttempts',
        required: false,
      },
      {
        model: bookingRefund,
        as: 'refunds',
        required: false,
      },
      {
        model: users,
        as: 'customer',
        required: false,
        attributes: ['id', 'stripeCustomerId'],
      },
    ],
  });
  if (!row) throw new NotFoundError('Booking not found');
  return row;
}

/** Cents already refunded. Stripe keeps this on the charge, not on the PaymentIntent. */
function refundedCents(intent) {
  const charge = intent?.latest_charge;
  return Math.max(
    Number(intent?.amount_refunded) || 0,
    (charge && typeof charge === 'object' && Number(charge.amount_refunded)) || 0
  );
}

async function piRefundable(paymentIntentId) {
  if (!paymentIntentId) {
    return { paymentIntentId: null, refundable: 0, received: 0, refunded: 0, status: null };
  }
  try {
    const intent = await getIntent(paymentIntentId, { expand: ['latest_charge'] });
    if (!intent) {
      return { paymentIntentId, refundable: 0, received: 0, refunded: 0, status: 'missing' };
    }
    if (intent.status !== 'succeeded') {
      return {
        paymentIntentId,
        refundable: 0,
        received: centsToMajor(intent.amount_received || intent.amount),
        refunded: centsToMajor(refundedCents(intent)),
        status: intent.status,
      };
    }
    const received = Number(intent.amount_received || 0);
    const refunded = refundedCents(intent);
    return {
      paymentIntentId,
      refundable: centsToMajor(Math.max(0, received - refunded)),
      received: centsToMajor(received),
      refunded: centsToMajor(refunded),
      status: intent.status,
    };
  } catch (err) {
    return {
      paymentIntentId,
      refundable: 0,
      received: 0,
      refunded: 0,
      status: 'error',
      error: err.message,
    };
  }
}

const CUSTOMER_FEE_CHARGES = new Set(['no_show_fee', 'reschedule_fee', 'storage_fee', 'cancellation_fee']);
const PICKUP_CHARGE_TYPES = new Set(['pickup', 'booking_auth_hold']);

function chargeTypeFromIntent(intent) {
  return String(intent?.metadata?.chargeType || '').toLowerCase();
}

function isPickupChargeType(chargeType) {
  return PICKUP_CHARGE_TYPES.has(String(chargeType || '').toLowerCase());
}

function labelForChargeType(chargeType, fallback) {
  const type = String(chargeType || '').toLowerCase();
  if (isPickupChargeType(type)) {
    return 'Pickup prepaid (minimum + service fee)';
  }
  if (type === 'delivery_balance') {
    return 'Invoice / delivery balance';
  }
  return fallback;
}

function intentMatchesBooking(intent, bookingRow) {
  const meta = intent?.metadata || {};
  const bookingId = String(bookingRow.id);
  const trackId = String(bookingRow.orderTrackId || '');
  if (meta.bookingId && String(meta.bookingId) === bookingId) return true;
  if (trackId && meta.orderTrackId && String(meta.orderTrackId) === trackId) {
    return true;
  }
  return false;
}

async function persistPickupPaymentIntentId(bookingRow, paymentIntentId) {
  if (!paymentIntentId || bookingRow.pickupPaymentIntentId === paymentIntentId) {
    return;
  }
  try {
    await booking.update(
      { pickupPaymentIntentId: paymentIntentId },
      { where: { id: bookingRow.id } }
    );
    bookingRow.pickupPaymentIntentId = paymentIntentId;
  } catch (err) {
    console.error(
      `[adminRefund] failed to persist pickupPaymentIntentId for booking ${bookingRow.id}:`,
      err.message
    );
  }
}

/**
 * Discover refundable charge buckets for a booking.
 * Invoice attempts + pickup PI + booking PI + Stripe customer list
 * (invoice success used to overwrite paymentIntentId and hide prepaid).
 */
async function collectChargeBuckets(bookingRow) {
  const buckets = [];
  const seen = new Set();

  const addPiBucket = async ({ key, kind, label, extra = {}, paymentIntentId }) => {
    if (!paymentIntentId || seen.has(paymentIntentId)) return;
    seen.add(paymentIntentId);
    const live = await piRefundable(paymentIntentId);
    buckets.push({
      key,
      kind,
      label,
      channel: 'card',
      ...extra,
      ...live,
    });
  };

  const attempts = (Array.isArray(bookingRow.invoicePaymentAttempts)
    ? bookingRow.invoicePaymentAttempts
    : []
  ).filter((a) => a.status === 'succeeded' && a.paymentIntentId);
  for (const attempt of attempts) {
    await addPiBucket({
      key: `invoice_${attempt.id}`,
      kind: 'invoice_charge',
      label: `Invoice charge #${attempt.attemptNumber || attempt.id}`,
      extra: {
        attemptType: attempt.attemptType,
        amountRecorded: money(attempt.amount),
      },
      paymentIntentId: attempt.paymentIntentId,
    });
  }

  if (bookingRow.pickupPaymentIntentId) {
    await addPiBucket({
      key: 'pickup_payment_intent',
      kind: 'pickup_prepaid',
      label: 'Pickup prepaid (minimum + service fee)',
      paymentIntentId: bookingRow.pickupPaymentIntentId,
    });
  }

  if (bookingRow.paymentIntentId) {
    await addPiBucket({
      key: 'booking_payment_intent',
      kind: 'booking_capture',
      label: 'Booking / latest card capture',
      paymentIntentId: bookingRow.paymentIntentId,
    });
  }

  const tips = Array.isArray(bookingRow.tips) ? bookingRow.tips : [];
  for (const tipRow of tips) {
    const isExtra =
      String(tipRow.source || '').toLowerCase() === TIP_SOURCE.POST_COMPLETE;
    const pi = tipRow.stripePaymentIntentId;
    if (!pi || seen.has(pi)) continue;
    seen.add(pi);
    const live = await piRefundable(pi);
    buckets.push({
      key: `tip_${tipRow.id}`,
      kind: isExtra ? 'extra_tip' : 'booking_tip',
      label: isExtra ? 'Extra tip (after delivery)' : 'Booking tip',
      channel: tipRow.paymentType === 'cash' ? 'cash' : 'card',
      tipId: tipRow.id,
      tipAmount: money(tipRow.amount),
      amountRecorded: money(tipRow.amount),
      ...live,
    });
  }

  const stripeCustomerId = bookingRow.customer?.stripeCustomerId;
  if (stripeCustomerId) {
    const intents = await listPaymentIntentsForCustomer(stripeCustomerId);
    for (const intent of intents) {
      if (!intent?.id || seen.has(intent.id)) continue;
      if (!intentMatchesBooking(intent, bookingRow)) continue;
      const chargeType = chargeTypeFromIntent(intent);
      const kind = isPickupChargeType(chargeType)
        ? 'pickup_prepaid'
        : chargeType === 'delivery_balance'
          ? 'invoice_charge'
          : 'card_charge';
      await addPiBucket({
        key: `stripe_${intent.id}`,
        kind,
        label: labelForChargeType(chargeType, 'Card charge for this order'),
        extra: { chargeType, amountRecorded: centsToMajor(intent.amount_received || intent.amount) },
        paymentIntentId: intent.id,
      });
    }
  }

  const discoveredPickup = buckets.find(
    (b) => isPickupChargeType(b.chargeType) || b.kind === 'pickup_prepaid'
  );
  if (discoveredPickup?.paymentIntentId && !bookingRow.pickupPaymentIntentId) {
    await persistPickupPaymentIntentId(bookingRow, discoveredPickup.paymentIntentId);
  }

  const kindRank = (kind) => {
    if (kind === 'pickup_prepaid') return 0;
    if (kind === 'invoice_charge' || kind === 'booking_capture') return 1;
    if (kind === 'booking_tip') return 2;
    if (kind === 'extra_tip') return 3;
    return 4;
  };
  buckets.sort((a, b) => kindRank(a.kind) - kindRank(b.kind));

  return buckets;
}

/** Stripe's fees on this order that its shop may have to pay. */
async function shopStripeFee(bookingId) {
  const sum = await stripeFee.sum('fee', { where: { bookingId: Number(bookingId), shopPays: true } });
  return money(sum);
}

async function buildRefundPreview(bookingId, requestedAmount = null) {
  const bookingRow = await loadBookingForRefund(bookingId);
  // A refund is in the booking's currency (its zone's).
  const { currencyCode, currencySymbol } = await zoneCurrency(bookingRow.zoneId);
  const billing = bookingRow.billingDetail;
  const tipsSummary = summarizeTips(bookingRow.tips);
  const channel = classifyAgentEarningChannel(bookingRow);
  const agentUserId = await resolveShopOwnerUserId(bookingRow.laundryShopId);

  const chargeBuckets = await collectChargeBuckets(bookingRow);
  const cardRefundable = money(
    chargeBuckets.reduce((s, b) => s + (b.channel === 'card' ? b.refundable : 0), 0)
  );

  const priorRefunds = (bookingRow.refunds || []).map((r) => ({
    id: r.id,
    amount: money(r.amount),
    mode: r.mode,
    channel: r.channel,
    reason: r.reason,
    commissionClawback: money(r.commissionClawback),
    cashCollectedReversal: money(r.cashCollectedReversal),
    extraTipClawback: money(r.extraTipClawback),
    refundSharePercent: money(r.refundSharePercent),
    createdAt: r.createdAt,
    status: r.status,
  }));
  const alreadyRefundedAdmin = money(
    priorRefunds.reduce((s, r) => s + r.amount, 0)
  );

  const netCashCollected = agentUserId
    ? await getNetCashCollectedForBooking(bookingId)
    : 0;
  const walletCommission = agentUserId
    ? await getNetCommissionForBooking(bookingId)
    : 0;
  // Wallet is source of truth once posted; billing is the fallback before credit.
  const netCommission = money(
    walletCommission > 0.009 ? walletCommission : billing?.agentEarning
  );
  const netExtraTip = agentUserId
    ? await getNetExtraTipForBooking(bookingId)
    : money(tipsSummary.extraTipAmount);

  const cashRefundable = channel === 'cash' || netCashCollected > 0
    ? netCashCollected
    : 0;

  const refundableNow = money(cardRefundable + cashRefundable);

  const agentEarningOriginal = money(billing?.agentEarning);
  const platformShareOriginal = money(billing?.zoneAdminCommission);
  const serviceFee = money(billing?.serviceCharge);
  const laundryHint = money(
    (billing?.total || bookingRow.orderAmount || 0) - serviceFee - tipsSummary.bookingTipAmount
  );

  // Customer credit on this order: a full refund gives it back as credit, never to the card.
  const creditOnOrder = await require('../promotions/customerCreditService').returnableOnBooking(bookingId);
  // Only credit paid for it (nothing on the card or in cash): a full refund returns the credit.
  const creditOnly =
    refundableNow <= 0.009 &&
    creditOnOrder.total > 0.009 &&
    Boolean(bookingRow.paymentConfirmed) &&
    // A card hold not taken yet: cancel the order instead (that releases the hold too).
    !chargeBuckets.some((b) => b.channel === 'card' && ['requires_capture', 'error'].includes(b.status));

  const amount =
    requestedAmount == null || requestedAmount === ''
      ? refundableNow
      : money(requestedAmount);

  if (amount < 0) {
    throw new ValidationError('Refund amount cannot be negative');
  }
  if (amount - refundableNow > 0.009) {
    throw new ValidationError(
      `Refund amount ${currencySymbol}${amount.toFixed(2)} exceeds refundable ${currencySymbol}${refundableNow.toFixed(2)}`
    );
  }

  // This refund vs remaining refundable. Booking tip lives inside agentEarning /
  // booking_commission, so a full remaining refund claws 100% of net commission.
  // Customer fees charged on their own are not order money (and are given back last): £40 of a
  // £40 order + £10 no-show fee is the whole order, not 80% of it.
  const orderRefundable = money(
    refundableNow - chargeBuckets.reduce((s, b) => s + (CUSTOMER_FEE_CHARGES.has(b.chargeType) ? b.refundable : 0), 0)
  );
  const shareBase = orderRefundable > 0 ? orderRefundable : refundableNow;
  const share = creditOnly ? 1 : shareBase > 0 ? Math.min(1, amount / shareBase) : 0;
  const sharePercent = money(share * 100);

  // Allocate card portion first, then cash.
  let remaining = amount;
  const cardPortion = money(Math.min(remaining, cardRefundable));
  remaining = money(remaining - cardPortion);
  const cashPortion = money(Math.min(remaining, cashRefundable));

  const allocations = [];
  let left = cardPortion;
  for (const bucket of chargeBuckets) {
    if (bucket.channel !== 'card' || bucket.refundable <= 0 || left <= 0) continue;
    const take = money(Math.min(left, bucket.refundable));
    if (take <= 0) continue;
    allocations.push({
      ...bucket,
      allocate: take,
    });
    left = money(left - take);
  }
  if (cashPortion > 0) {
    allocations.push({
      key: 'cash_manual',
      kind: 'cash_collected',
      label: 'Cash collected (manual return to customer)',
      channel: 'cash',
      paymentIntentId: null,
      refundable: cashRefundable,
      allocate: cashPortion,
    });
  }

  const extraTipAllocated = money(
    allocations
      .filter((a) => a.kind === 'extra_tip')
      .reduce((s, a) => s + a.allocate, 0)
  );

  const projectedCommissionClawback = money(
    Math.min(netCommission, netCommission * share)
  );
  const projectedPlatformClawback = money(
    Math.min(platformShareOriginal, platformShareOriginal * share)
  );
  const projectedCashReversal = cashPortion;
  const projectedExtraTipClawback = money(
    Math.min(netExtraTip, extraTipAllocated)
  );

  let agentSettlementAfter = null;
  if (agentUserId) {
    try {
      const summary = await getWalletSummary(agentUserId);
      // One net position (see agentWalletService.netShopPosition): the cash
      // reversal is a cash_refunded credit, the clawbacks are debits.
      const netBefore = money(summary.platformOwesAgent - summary.cashDueToPlatform);
      const netAfter = money(
        netBefore + projectedCashReversal - projectedCommissionClawback - projectedExtraTipClawback
      );
      const dueAfter = netAfter < 0 ? money(-netAfter) : 0;
      const owesAfter = netAfter > 0 ? netAfter : 0;
      agentSettlementAfter = {
        before: {
          cashDueToPlatform: money(summary.cashDueToPlatform),
          platformOwesAgent: money(summary.platformOwesAgent),
          totalEarning: money(summary.totalEarning),
          totalEarningCard: money(summary.totalEarningCard),
          totalEarningCash: money(summary.totalEarningCash),
          totalCashCollected: money(summary.totalCashCollected),
        },
        projectedDelta: {
          cashDueToPlatform: money(dueAfter - money(summary.cashDueToPlatform)),
          platformOwesAgent: money(owesAfter - money(summary.platformOwesAgent)),
          agentEarning: money(-projectedCommissionClawback),
          cashCollectedNet: money(-projectedCashReversal),
        },
      };
    } catch (_) {
      agentSettlementAfter = null;
    }
  }

  const isFull = amount >= refundableNow - 0.009;
  const eligible = creditOnly || (
    refundableNow > 0.009 &&
    (money(billing?.total) > 0 ||
      bookingRow.paymentConfirmed ||
      billing?.paymentStatus === 'Paid' ||
      chargeBuckets.some((b) => b.refundable > 0) ||
      netCashCollected > 0));

  return {
    bookingId: bookingRow.id,
    orderTrackId: bookingRow.orderTrackId,
    bookingStatusId: bookingRow.bookingStatusId,
    currency: currencyCode,
    currencySymbol,
    eligible,
    eligibilityMessage: eligible
      ? null
      : 'Nothing refundable on this order (no successful card capture or cash collected).',
    // Null when a part of the money may go back now; else why not (a full refund still may).
    partialBlockedReason: partialRefundBlockedReason({
      bookingStatusId: bookingRow.bookingStatusId,
      paymentStatus: billing?.paymentStatus,
    }),
    paymentChannel: channel,
    paymentType: bookingRow.paymentType,
    billingPaymentStatus: billing?.paymentStatus || null,
    economics: {
      orderTotal: money(billing?.total || bookingRow.orderAmount),
      laundrySubtotalHint: laundryHint,
      serviceFee,
      serviceFeeKeptBy: 'returned_to_customer_if_in_stripe_charge',
      bookingTip: money(tipsSummary.bookingTipAmount),
      bookingTipTo: 'agent_100_percent',
      extraTip: money(tipsSummary.extraTipAmount),
      extraTipTo: 'agent_100_percent',
      agentEarningOriginal,
      agentEarningNetNow: netCommission,
      platformShareOriginal,
      agentCommissionNote:
        'Agent earning = laundry share (zone %) + booking tip. Service fee stays with platform.',
    },
    charges: chargeBuckets,
    // What Stripe kept on the order's payments and does not give back. The admin says whose
    // fault the refund is when a shop could have to pay it.
    stripeFee: agentUserId ? await shopStripeFee(bookingId) : 0,
    cash: {
      netCollected: netCashCollected,
      refundable: cashRefundable,
      note: 'Cash refunds are marked in-app; Stripe is not used. Staff must return cash to the customer.',
    },
    // Credit given back only with a full refund (customerReceives.credit says if this one is).
    credit: {
      onOrder: creditOnOrder.total,
      atBooking: creditOnOrder.atBooking,
      onlyCredit: creditOnly,
      note: creditOnOrder.total > 0
        ? `${currencySymbol}${creditOnOrder.total.toFixed(2)} of this order was paid with customer credit. It goes back to the customer's credit with a full refund, not to the card.`
        : null,
    },
    alreadyRefunded: alreadyRefundedAdmin,
    priorRefunds,
    refundableNow,
    requestedAmount: amount,
    mode: isFull ? 'full' : 'partial',
    refundSharePercent: sharePercent,
    allocations,
    impact: {
      customerReceives: {
        cardViaStripe: cardPortion,
        cashManual: cashPortion,
        credit: isFull ? creditOnOrder.total : 0,
        total: amount,
      },
      agent: {
        commissionClawback: projectedCommissionClawback,
        commissionClawbackPercentOfNet: netCommission
          ? money((projectedCommissionClawback / netCommission) * 100)
          : 0,
        remainingCommission: money(netCommission - projectedCommissionClawback),
        extraTipClawback: projectedExtraTipClawback,
        remainingExtraTip: money(netExtraTip - projectedExtraTipClawback),
        cashCollectedReversal: projectedCashReversal,
        remainingCashCollected: money(netCashCollected - projectedCashReversal),
      },
      platform: {
        platformShareClawback: projectedPlatformClawback,
        remainingPlatformShare: money(
          platformShareOriginal - projectedPlatformClawback
        ),
        serviceFeeUnchanged: serviceFee,
        stripeOutflow: cardPortion,
      },
      settlement: agentSettlementAfter,
    },
  };
}

function allocateAmountAcrossBuckets(preview, amount) {
  // Recompute allocations for exact amount from preview buckets.
  const cardRefundable = money(
    preview.charges.reduce(
      (s, b) => s + (b.channel === 'card' ? b.refundable : 0),
      0
    )
  );
  const cashRefundable = money(preview.cash.refundable);
  let remaining = money(amount);
  const cardPortion = money(Math.min(remaining, cardRefundable));
  remaining = money(remaining - cardPortion);
  const cashPortion = money(Math.min(remaining, cashRefundable));

  const allocations = [];
  let left = cardPortion;
  for (const bucket of preview.charges) {
    if (bucket.channel !== 'card' || bucket.refundable <= 0 || left <= 0) continue;
    const take = money(Math.min(left, bucket.refundable));
    if (take <= 0) continue;
    allocations.push({ ...bucket, allocate: take });
    left = money(left - take);
  }
  if (cashPortion > 0) {
    allocations.push({
      key: 'cash_manual',
      kind: 'cash_collected',
      label: 'Cash collected (manual return to customer)',
      channel: 'cash',
      paymentIntentId: null,
      refundable: cashRefundable,
      allocate: cashPortion,
    });
  }
  return { allocations, cardPortion, cashPortion };
}

async function issueRefund(bookingId, payload = {}, adminUserId = null) {
  // repriced: the invoice itself already went down (e.g. on-hold pieces returned
  // uncleaned) and its commission was recomputed. Only the shop's already
  // credited share above the new earning is clawed back (payload.commissionClawback),
  // the billed amounts are not touched again and the order never turns "Refunded".
  const repriced = payload.repriced === true;
  const reason = String(payload.reason || '').trim();
  if (!reason) throw new ValidationError('Refund reason is required');

  // Whose fault: with 'shop' the shop pays Stripe's fee even when it earned nothing.
  const faultBy = payload.faultBy || null;
  if (faultBy && !['shop', 'platform'].includes(faultBy)) {
    throw new ValidationError("faultBy must be 'shop' or 'platform'");
  }

  const note = payload.note != null ? String(payload.note).trim() : null;
  const idempotencyKey =
    payload.idempotencyKey ||
    `admin-refund-${bookingId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  const existing = await bookingRefund.findOne({
    where: { idempotencyKey },
  });
  if (existing) {
    return {
      message: 'Refund already processed (idempotent replay)',
      refund: existing,
      replay: true,
    };
  }

  const preview = await buildRefundPreview(
    bookingId,
    payload.amount != null ? payload.amount : undefined
  );
  if (!preview.eligible) {
    throw new ValidationError(preview.eligibilityMessage || 'Refund not allowed');
  }

  const amount =
    payload.mode === 'full' || payload.amount == null || payload.amount === ''
      ? preview.refundableNow
      : money(payload.amount);

  if (amount <= 0 && !preview.credit.onlyCredit) throw new ValidationError('Refund amount must be greater than zero');
  if (amount - preview.refundableNow > 0.009) {
    throw new ValidationError(
      `Refund amount exceeds refundable ${preview.currencySymbol}${preview.refundableNow.toFixed(2)}`
    );
  }

  // Automatic overpayment refunds (repriced) follow the new bill and are always allowed.
  if (!repriced && preview.partialBlockedReason && amount < preview.refundableNow - 0.009) {
    throw new ValidationError(preview.partialBlockedReason);
  }

  const livePreview = await buildRefundPreview(bookingId, amount);
  const refundCurrency = livePreview.currency;
  const { allocations, cardPortion, cashPortion } = allocateAmountAcrossBuckets(
    livePreview,
    amount
  );

  const bookingRow = await loadBookingForRefund(bookingId);
  const agentUserId = await resolveShopOwnerUserId(bookingRow.laundryShopId);
  const orderLabel = bookingRow.orderTrackId || String(bookingId);
  const customerId = bookingRow.customerId;

  const stripeRefundIds = [];
  const paymentAllocations = [];
  let stripeFailed = null;

  for (const alloc of allocations) {
    if (alloc.channel !== 'card' || !alloc.paymentIntentId || !(alloc.allocate > 0)) {
      if (alloc.channel === 'cash' && alloc.allocate > 0) {
        paymentAllocations.push({
          kind: alloc.kind,
          channel: 'cash',
          amount: alloc.allocate,
          stripeRefundId: null,
          status: 'manual_cash',
        });
      }
      continue;
    }
    try {
      const refund = await refundPaymentIntent(alloc.paymentIntentId, alloc.allocate, {
        reason: 'requested_by_customer',
        idempotencyKey: `${idempotencyKey}-${alloc.key}`.slice(0, 255),
        metadata: {
          ...Object.fromEntries(
            Object.entries(payload.stripeMetadata || {}).map(([k, v]) => [k, String(v ?? '').slice(0, 500)])
          ),
          bookingId: String(bookingId),
          orderTrackId: orderLabel,
          type: payload.stripeType || 'admin_invoice_refund',
          kind: alloc.kind,
          reason: reason.slice(0, 200),
          adminUserId: adminUserId != null ? String(adminUserId) : '',
        },
      });
      const refundedMajor = refund?.alreadyRefunded
        ? 0
        : refund?.amount != null
          ? centsToMajor(refund.amount)
          : alloc.allocate;
      if (refund?.id) stripeRefundIds.push(refund.id);
      paymentAllocations.push({
        kind: alloc.kind,
        channel: 'card',
        paymentIntentId: alloc.paymentIntentId,
        amount: refundedMajor || alloc.allocate,
        stripeRefundId: refund?.id || null,
        status: refund?.alreadyRefunded ? 'already_refunded' : refund?.status || 'succeeded',
      });

      if (refundedMajor > 0 && customerId) {
        try {
          await wallet.create({
            userId: customerId,
            bookingId,
            referenceType: 'customer_refund',
            amount: refundedMajor,
            type: 'credit',
            description: `Admin refund (${alloc.kind}) for order #${orderLabel}`,
            currency: refundCurrency,
            status: 'completed',
          });
        } catch (walletErr) {
          // One customer_refund row per order (wallets unique key): a second card bucket
          // or a later refund on the same order adds to it, so the total stays right.
          let merged = false;
          if (walletErr?.name === 'SequelizeUniqueConstraintError') {
            try {
              const prior = await wallet.findOne({
                where: { userId: customerId, bookingId, referenceType: 'customer_refund' },
              });
              if (prior) {
                await prior.increment('amount', { by: refundedMajor });
                merged = true;
              }
            } catch (_) {
              /* logged below */
            }
          }
          if (!merged) {
            console.error(
              `⚠️ Customer wallet ledger failed after admin refund booking ${bookingId}:`,
              walletErr.message
            );
          }
        }
      }
    } catch (err) {
      stripeFailed = err.message;
      paymentAllocations.push({
        kind: alloc.kind,
        channel: 'card',
        paymentIntentId: alloc.paymentIntentId,
        amount: alloc.allocate,
        stripeRefundId: null,
        status: 'failed',
        error: err.message,
      });
      break;
    }
  }

  if (stripeFailed && paymentAllocations.every((a) => a.status === 'failed')) {
    throw new ValidationError(`Stripe refund failed: ${stripeFailed}`);
  }

  const impact = livePreview.impact;
  const commissionClawback = repriced
    ? money(Math.max(0, Number(payload.commissionClawback) || 0))
    : impact.agent.commissionClawback;
  const platformShareClawback = repriced ? 0 : impact.platform.platformShareClawback;
  const cashCollectedReversal = repriced ? 0 : impact.agent.cashCollectedReversal;
  const extraTipClawback = repriced ? 0 : impact.agent.extraTipClawback;

  const channel =
    cardPortion > 0 && cashPortion > 0
      ? 'mixed'
      : cashPortion > 0
        ? 'cash'
        : livePreview.credit.onlyCredit
          ? 'credit'
          : 'card';

  const refundRow = await bookingRefund.create({
    bookingId,
    adminUserId: adminUserId || null,
    mode: !repriced && amount >= livePreview.refundableNow - 0.009 ? 'full' : 'partial',
    channel,
    amount,
    currency: refundCurrency,
    reason,
    faultBy,
    note,
    stripeRefundIds,
    paymentAllocations,
    commissionClawback,
    platformShareClawback,
    cashCollectedReversal,
    extraTipClawback,
    refundSharePercent: livePreview.refundSharePercent,
    breakdown: livePreview,
    status: stripeFailed ? 'partial_failed' : 'succeeded',
    idempotencyKey,
  });

  if (agentUserId) {
    await clawbackCommissionForRefund({
      bookingId,
      agentUserId,
      amount: commissionClawback,
      currency: refundCurrency,
      orderLabel,
      refundId: refundRow.id,
    });
    await reverseCashCollectedForRefund({
      bookingId,
      agentUserId,
      amount: cashCollectedReversal,
      currency: refundCurrency,
      orderLabel,
      refundId: refundRow.id,
    });
    await clawbackExtraTipForRefund({
      bookingId,
      agentUserId,
      amount: extraTipClawback,
      currency: refundCurrency,
      orderLabel,
      refundId: refundRow.id,
    });
  }

  // Remaining refundable after Stripe/cash movement — full refund zeros agent share.
  const after = await buildRefundPreview(bookingId);
  const isFullRefund =
    !repriced && (after.refundableNow <= 0.02 || refundRow.mode === 'full');

  if (isFullRefund && agentUserId) {
    const leftoverCommission = await getNetCommissionForBooking(bookingId);
    if (leftoverCommission > 0.009) {
      await clawbackCommissionForRefund({
        bookingId,
        agentUserId,
        amount: leftoverCommission,
        currency: refundCurrency,
        orderLabel,
        refundId: `${refundRow.id}-full`,
      });
    }
    const leftoverTip = await getNetExtraTipForBooking(bookingId);
    if (leftoverTip > 0.009) {
      await clawbackExtraTipForRefund({
        bookingId,
        agentUserId,
        amount: leftoverTip,
        currency: refundCurrency,
        orderLabel,
        refundId: `${refundRow.id}-full`,
      });
    }
  }

  // A no-show / reschedule / storage / cancellation fee that went back with this refund:
  // the shop's share of it goes back too. The card refund stands whatever happens here.
  const policyFeeClawback = repriced
    ? 0
    : await require('../outstandingFeeService')
        .clawbackRefundedFees(bookingId, { charges: after.charges, nothingLeft: after.refundableNow <= 0.02 })
        .catch((err) => {
          console.error(`[adminRefund] booking ${bookingId}: customer fee not taken back from the shop:`, err.message);
          return 0;
        });

  // Persist billed commission = wallet net so totals cannot resurrect the refunded share.
  const billing = bookingRow.billingDetail;
  if (billing && !repriced) {
    const nextAgent = isFullRefund
      ? 0
      : netAgentEarning({
          billed: money(Math.max(0, money(billing.agentEarning) - commissionClawback)),
          credited: agentUserId ? await getNetCommissionForBooking(bookingId) : 0,
          clawed: 0,
        });
    const nextPlatform = isFullRefund
      ? 0
      : money(
          Math.max(0, money(billing.zoneAdminCommission) - platformShareClawback)
        );
    await billingDetails.update(
      {
        agentEarning: nextAgent,
        zoneAdminCommission: nextPlatform,
      },
      { where: { bookingId } }
    );
  }

  // Full remaining refund → Refunded status.
  let creditReturned = 0;
  if (isFullRefund && livePreview.credit.onOrder > 0) {
    creditReturned = livePreview.credit.onOrder;
    // Only the booking part was money towards the bill (the invoice part is a discount on it).
    await refundRow.update({ creditReturned: livePreview.credit.atBooking });
  }
  if (isFullRefund && bookingRow.bookingStatusId !== REFUNDED) {
    await booking.update(
      { bookingStatusId: REFUNDED },
      { where: { id: bookingId } }
    );
    // Full refund: the promotions it used count as unused again (usage + campaign budget).
    await require("../promotions/bookingPromotionService").reverseForBooking(bookingId, "Full refund");
    // A referred friend's first order refunded: the inviter's reward is not given / taken back.
    await require("../referrals/referralService").onBookingRefunded(bookingId);
    const now = new Date();
    try {
      await bookingHistory.create({
        bookingId,
        date: now.toISOString().slice(0, 10),
        time: now.toTimeString().slice(0, 5),
        bookingStatusId: REFUNDED,
      });
    } catch (histErr) {
      console.error(
        `[adminRefund] booking history failed booking ${bookingId}:`,
        histErr.message
      );
    }
  }

  notifyRefundParties({
    bookingRow,
    amount,
    currencySymbol: livePreview.currencySymbol,
    channel,
    mode: refundRow.mode,
    reason,
    commissionClawback,
    cashCollectedReversal,
    agentUserId,
    remainingRefundable: after.refundableNow,
    creditReturned,
    why: repriced ? payload.why || null : null,
    emailLines: Array.isArray(payload.emailLines) ? payload.emailLines : [],
  });

  // The refund is complete: who pays Stripe's fee can be worked out now.
  require('../payments/stripeFeeService').syncSoon();

  let settlement = null;
  if (agentUserId) {
    try {
      settlement = await getWalletSummary(agentUserId);
    } catch (_) {
      settlement = null;
    }
  }

  return {
    message: 'Refund issued',
    refund: refundRow,
    policyFeeClawback,
    preview: livePreview,
    remainingRefundable: after.refundableNow,
    bookingStatusId:
      !repriced && after.refundableNow <= 0.02 ? REFUNDED : bookingRow.bookingStatusId,
    settlement: settlement
      ? {
          cashDueToPlatform: money(settlement.cashDueToPlatform),
          platformOwesAgent: money(settlement.platformOwesAgent),
          totalEarning: money(settlement.totalEarning),
        }
      : null,
  };
}

async function listRefundsForBooking(bookingId) {
  const rows = await bookingRefund.findAll({
    where: { bookingId },
    order: [['id', 'DESC']],
    include: [
      {
        model: users,
        as: 'admin',
        attributes: ['id', 'firstName', 'lastName', 'email'],
        required: false,
      },
    ],
  });
  return rows;
}

function publicRefundItem(row) {
  return {
    id: row.id,
    amount: money(row.amount),
    creditReturned: money(row.creditReturned),
    mode: row.mode,
    channel: row.channel,
    reason: row.reason || null,
    createdAt: row.createdAt,
    status: row.status,
    // Overpayment given back after the bill itself went down (already off the bill).
    repriced: isRepricedRefund(row),
  };
}

const REFUND_COUNTED_STATUSES = ['succeeded', 'partial_failed'];

async function getPublicRefundSummary(bookingId, options = {}) {
  const rows = await bookingRefund.findAll({
    where: {
      bookingId,
      status: { [Op.in]: REFUND_COUNTED_STATUSES },
    },
    attributes: [
      'id',
      'amount',
      'creditReturned',
      'mode',
      'channel',
      'reason',
      'createdAt',
      'status',
      'idempotencyKey',
    ],
    order: [['id', 'DESC']],
  });
  const history = rows.map(publicRefundItem);
  const totalRefunded = money(history.reduce((s, r) => s + r.amount, 0));
  const repricedRefunded = money(
    history.reduce((s, r) => s + (r.repriced ? r.amount : 0), 0)
  );
  const bookingStatusId = Number(options.bookingStatusId || 0);
  const isFullyRefunded =
    bookingStatusId === REFUNDED ||
    options.isFullyRefunded === true ||
    (totalRefunded > 0 && Number(options.refundableNow) <= 0.02);
  return {
    totalRefunded,
    // Customer credit given back on top of it (it was never on the card).
    creditReturned: money(history.reduce((s, r) => s + r.creditReturned, 0)),
    // Split of totalRefunded: overpayment after the bill went down vs refunds off the bill.
    repricedRefunded,
    otherRefunded: money(totalRefunded - repricedRefunded),
    count: history.length,
    hasRefund: totalRefunded > 0.009 || history.length > 0,
    isFullyRefunded,
    latest: history[0] || null,
    history,
  };
}

/** Refunds taken off the bill, by whose money they were: { shop, platform }. Admin only. */
async function refundsTakenFrom(bookingId) {
  const rows = await bookingRefund.findAll({
    where: { bookingId, status: { [Op.in]: REFUND_COUNTED_STATUSES } },
    attributes: REFUND_ATTRIBUTES,
    raw: true,
  });
  const parts = rows.map(refundSplit);
  return {
    shop: money(parts.reduce((t, p) => t + p.shop, 0)),
    platform: money(parts.reduce((t, p) => t + p.commission + p.platform, 0)),
  };
}

/**
 * Batch refund totals for order lists (admin + customer).
 * @returns {Map<number, { totalRefunded: number, count: number, latestReason: string|null, latestChannel: string|null }>}
 */
async function getRefundAggregatesByBookingIds(bookingIds) {
  const ids = [...new Set((bookingIds || []).map((id) => Number(id)).filter((id) => id > 0))];
  const out = new Map();
  if (!ids.length) return out;

  const rows = await bookingRefund.findAll({
    where: {
      bookingId: { [Op.in]: ids },
      status: { [Op.in]: REFUND_COUNTED_STATUSES },
    },
    attributes: ['id', 'bookingId', 'amount', 'reason', 'channel', 'createdAt'],
    order: [['id', 'DESC']],
  });

  for (const row of rows) {
    const bookingId = Number(row.bookingId);
    const prev = out.get(bookingId) || {
      totalRefunded: 0,
      count: 0,
      latestReason: null,
      latestChannel: null,
    };
    prev.totalRefunded = money(prev.totalRefunded + money(row.amount));
    prev.count += 1;
    if (!prev.latestReason && row.reason) prev.latestReason = String(row.reason);
    if (!prev.latestChannel && row.channel) prev.latestChannel = String(row.channel);
    out.set(bookingId, prev);
  }
  return out;
}

function notifyRefundParties({
  bookingRow,
  amount,
  currencySymbol, // the booking zone's (refund preview)
  channel,
  mode,
  reason,
  commissionClawback,
  cashCollectedReversal,
  agentUserId,
  remainingRefundable,
  creditReturned = 0, // customer credit given back with this refund
  why = null, // e.g. "the items returned uncleaned" (automatic refunds)
  emailLines = [], // [{ label, amount }] shown in the refund email
}) {
  const orderLabel = bookingRow.orderTrackId || String(bookingRow.id);
  const amountLabel = money(amount).toFixed(2);
  const isCash = channel === 'cash' || channel === 'mixed';
  const isFull = mode === 'full' || remainingRefundable <= 0.02;
  const customerTitle = isFull ? 'Refund issued' : 'Partial refund issued';
  const creditText = `${currencySymbol}${money(creditReturned).toFixed(2)} is back in your credit`;
  const customerBody = channel === 'credit'
    ? `Order ${orderLabel} was refunded: ${creditText}.`
    : isCash
    ? `${currencySymbol}${amountLabel} cash refund is recorded for order ${orderLabel}. Please collect it from the shop or driver.`
    : `${currencySymbol}${amountLabel} has been refunded to your card ${why ? `for ${why} on` : 'for'} order ${orderLabel}. It can take a few working days to appear on your statement.${creditReturned > 0 ? ` ${creditText} too.` : ''}`;

  const payload = {
    bookingId: String(bookingRow.id),
    orderId: String(bookingRow.id),
    orderTrackId: String(bookingRow.orderTrackId || ''),
    type: 'ORDER_REFUNDED',
    amount: amountLabel,
    mode: String(mode || ''),
    channel: String(channel || ''),
    remainingRefundable: money(remainingRefundable).toFixed(2),
  };

  if (bookingRow.customerId) {
    sendNotification(
      bookingRow.customerId,
      customerTitle,
      customerBody,
      payload
    ).catch((err) =>
      console.error(
        `[adminRefund] customer notify failed booking ${bookingRow.id}:`,
        err.message
      )
    );
  }

  if (bookingRow.customerId) {
    // Same refund by email (queued; retried by the outbox).
    users
      .findByPk(bookingRow.customerId, { attributes: ['id', 'email', 'firstName'] })
      .then((customer) => {
        if (!customer?.email) return;
        const { enqueueEmail } = require('../email/emailOutbox');
        return enqueueEmail('refundIssued', {
          email: customer.email,
          userName: customer.firstName || 'there',
          orderNumber: orderLabel,
          amount: `${currencySymbol}${amountLabel}`,
          channel,
          why: why || '',
          lines: [
            ...(emailLines || []),
            ...(creditReturned > 0 ? [{ label: 'Back in your credit', amount: creditReturned }] : []),
          ].map((l) => ({
            label: l.label,
            amount: `${currencySymbol}${money(l.amount).toFixed(2)}`,
          })),
        });
      })
      .catch((err) =>
        console.error(`[adminRefund] refund email failed booking ${bookingRow.id}:`, err.message)
      );
  }

  if (agentUserId) {
    const claw = money(commissionClawback).toFixed(2);
    const cashBack = money(cashCollectedReversal).toFixed(2);
    const agentTitle = `Refund on order ${orderLabel}`;
    const agentBody = isCash
      ? `Admin recorded a ${currencySymbol}${amountLabel} cash refund. Return ${currencySymbol}${cashBack} cash to the customer. Your commission on this order is reduced by ${currencySymbol}${claw}.`
      : why
        ? `${currencySymbol}${amountLabel} was refunded to the customer for ${why}.${Number(claw) > 0 ? ` Your commission on this order is reduced by ${currencySymbol}${claw}.` : ''}`
        : `Admin refunded ${currencySymbol}${amountLabel} to the customer. Your commission on this order is reduced by ${currencySymbol}${claw}.`;
    sendNotification(agentUserId, agentTitle, agentBody, {
      ...payload,
      type: 'ORDER_UPDATE',
      commissionClawback: claw,
      cashToReturn: cashBack,
      reason: String(reason || '').slice(0, 120),
    }).catch((err) =>
      console.error(
        `[adminRefund] agent notify failed booking ${bookingRow.id}:`,
        err.message
      )
    );
  }
}

module.exports = {
  buildRefundPreview,
  issueRefund,
  listRefundsForBooking,
  getPublicRefundSummary,
  refundsTakenFrom,
  getRefundAggregatesByBookingIds,
};
