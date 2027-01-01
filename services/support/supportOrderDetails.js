'use strict';

/**
 * The order behind a support ticket, ready to show: a short summary for the customer app,
 * and everything staff need to answer without opening the order (bill, address, customer
 * notes, on-hold items, cancellation). Read only; a part that cannot be read is left out
 * (null / []), so one broken order never stops a ticket from opening.
 */

const models = require('../../models');
const catalog = require('./supportCatalog');
const orderTiming = require('./supportOrderTiming');
const rules = require('./supportCompensationRules');
const { resolveBookingOperationalTimeZone } = require('../../utils/countryTimeZone');
const { currencyOfZone } = require('../../utils/resolveDisplayCurrency');
const { buildPaymentSummaryForBooking, enrichPaymentSummary } = require('../../utils/invoicePaymentSummary');
const { attachInvoiceBill } = require('../../utils/invoiceBill');
const { sumActiveBookingServicesSubtotal } = require('../../utils/invoiceLineTotals');
const { bookingTipAmountFromTips } = require('../../utils/bookingTips');

const PICKUP_ATTEMPT_FAILED_STATUS = 3;
const DELIVERY_FAILED_STATUS = 15;

const num = (v) => (v == null || v === '' ? null : Number(v));
const isTrue = (v) => v === true || v === 1 || v === '1';
const text = (v) => {
  const s = v == null ? '' : String(v).trim();
  return s || null;
};

function select(sql, replacements) {
  return models.sequelize.query(sql, { replacements, type: models.sequelize.QueryTypes.SELECT });
}

/** One part of the page; an error is logged and the part is left out. */
async function part(label, fallback, fn) {
  try {
    return await fn();
  } catch (err) {
    console.error(`[support] order ${label}:`, err?.message || err);
    return fallback;
  }
}

async function statusTitleOf(b) {
  if (Number(b.bookingStatusId) === PICKUP_ATTEMPT_FAILED_STATUS && isTrue(b.pickupRescheduleRequired)) return 'Pickup Failed';
  if (Number(b.bookingStatusId) === DELIVERY_FAILED_STATUS) return 'Delivery Failed';
  const [row] = await select('SELECT title FROM bookingStatuses WHERE id = :id', { id: b.bookingStatusId });
  return row?.title || null;
}

/** An invoice exists, so the order has a final price (before that it is only an estimate). */
const hasInvoice = (b) => b.invoiceStatus === 'finalized';

/** The customer's bill, line by line, with the same numbers as the order screens. */
async function billFor(b) {
  if (!hasInvoice(b)) return null;
  const currency = await currencyOfZone(b.zoneId);
  if (!currency.currencyCode) return null;
  const [billing, tips, laundry] = await Promise.all([
    models.billingDetails.findOne({ where: { bookingId: b.id } }),
    models.tip.findAll({ where: { bookingId: b.id } }),
    sumActiveBookingServicesSubtotal(b.id),
  ]);
  if (!billing) return null;
  const summary = enrichPaymentSummary(
    buildPaymentSummaryForBooking(b.paymentType, {
      laundrySubtotal: laundry,
      serviceFee: Number(billing.serviceCharge) || 0,
      minimumOrderPayment: Number(billing.upfrontAmount) || 0,
      driverTip: bookingTipAmountFromTips(tips.map((t) => (t.toJSON ? t.toJSON() : t))),
      prepaidDriverTip: billing.prepaidTipAmount,
      creditAtBooking: billing.creditAtBooking,
      discount: Number(billing.discount) || 0,
      paidAfterBooking: billing.paidAfterBooking,
      currency: currency.currencyCode,
      currencySymbol: currency.currencySymbol,
    }),
    {
      paymentType: b.paymentType,
      balancePaymentMethod: b.balancePaymentMethod,
      balanceCollectedVia: b.balanceCollectedVia,
      paymentConfirmed: b.paymentConfirmed,
      billingPaymentStatus: billing.paymentStatus,
    }
  );
  await require('../outstandingFeeService').applyToPaymentSummary(summary, b.id);
  await attachInvoiceBill(summary, b.id);
  const bill = summary.bill;
  if (!bill) return null;
  return {
    currency: bill.currency,
    currencySymbol: bill.currencySymbol,
    lines: bill.lines.map(({ key, label, amount, sign, strong }) => ({ key, label, amount, sign, strong })),
    total: bill.totals.afterDiscount,
    leftToPay: bill.leftToPay,
    status: bill.status,
    note: bill.note || null,
  };
}

async function refundedTotal(bookingId) {
  const [row] = await select(
    `SELECT COALESCE(SUM(amount), 0) AS total FROM booking_refunds
      WHERE bookingId = :id AND deletedAt IS NULL AND status <> 'failed'`,
    { id: bookingId }
  );
  // Plus what the cancellation itself gave back (kept in the customer's ledger, not there).
  const { byCancellation } = await require('../payments/cancellationRefund').cardRefundsOf(bookingId);
  return Math.round(((Number(row?.total) || 0) + byCancellation) * 100) / 100;
}

/** Booked day as stored (a wall-clock date in the order's time zone), and when it was done. */
async function legsOf(b) {
  const [days] = await select(
    "SELECT DATE_FORMAT(collectionDate, '%Y-%m-%d') AS c, DATE_FORMAT(deliveryDate, '%Y-%m-%d') AS d FROM bookings WHERE id = :id",
    { id: b.id }
  );
  const timeZone = await resolveBookingOperationalTimeZone(b).catch(() => null);
  const leg = (date, from, to, completedAt) => {
    const t = orderTiming.legTiming({ date, from, to, completedAt, timeZone });
    return { booked: t.shouldBe, done: t.doneAtLabel };
  };
  return {
    collection: leg(days?.c || null, b.collectionTimeFrom, b.collectionTimeTo, b.pickupCompletedAt),
    delivery: leg(days?.d || null, b.deliveryTimeFrom, b.deliveryTimeTo, b.deliveryCompletedAt),
  };
}

/** The order card on the customer's ticket. `customerId` must match: never another person's order. */
async function customerOrderSummary(bookingId, customerId, shopNameFor) {
  if (!bookingId) return null;
  return part('summary', null, async () => {
    const b = await models.booking.findOne({ where: { id: bookingId, customerId } });
    if (!b) return null;
    const [status, legs, shopName, currency, refunded, bill] = await Promise.all([
      statusTitleOf(b),
      legsOf(b),
      shopNameFor(b.laundryShopId),
      currencyOfZone(b.zoneId),
      refundedTotal(b.id),
      part('bill', null, () => billFor(b)),
    ]);
    const stage = catalog.orderStageOf(b.bookingStatusId);
    return {
      bookingId: b.id,
      orderTrackId: b.orderTrackId,
      status,
      stage,
      shopName,
      ...legs,
      paymentType: b.paymentType,
      currency: currency.currencyCode || null,
      currencySymbol: currency.currencySymbol || null,
      // A cancelled order has no price to show.
      total: bill && stage !== 'cancelled' ? bill.total : null,
      leftToPay: bill && stage !== 'cancelled' ? bill.leftToPay : null,
      refunded,
    };
  });
}

/**
 * What the customer was given on a ticket. Only what is theirs to see: never who paid for
 * it, staff names or staff notes. "partial" means the customer got it, but the shop's share
 * could not be recorded.
 */
function customerCompensationJson(c) {
  const coupon = c.detailsJson?.coupon || null;
  return {
    id: c.id,
    kind: c.kind,
    label: rules.KIND_LABELS[c.kind] || 'Compensation',
    amount: num(c.amount),
    currency: c.currency || null,
    couponCode: c.kind === rules.KIND.COUPON ? c.couponCode || null : null,
    percentOff: c.kind === rules.KIND.COUPON && coupon?.discountType === 'percent' ? num(coupon.value) : null,
    minOrder: c.kind === rules.KIND.COUPON ? num(coupon?.minOrder) || null : null,
    validUntil: c.kind === rules.KIND.COUPON ? coupon?.expiresOn || null : null,
    givenAt: c.createdAt,
  };
}

async function customerCompensation(ticketId) {
  return part('compensation', [], async () => {
    const rows = await models.supportTicketCompensation.findAll({
      where: { ticketId, recipientType: 'customer', status: ['done', 'partial'] },
      order: [['id', 'ASC']],
    });
    return rows.map(customerCompensationJson);
  });
}

/** Last message of each ticket on the customer's side, for the ticket list. */
async function lastCustomerMessages(ticketIds) {
  if (!ticketIds.length) return new Map();
  return part('last messages', new Map(), async () => {
    const rows = await select(
      `SELECT m.ticketId, m.body, m.senderType FROM support_ticket_messages m
         JOIN (SELECT MAX(id) AS id FROM support_ticket_messages
                WHERE ticketId IN (:ids) AND channel = 'customer' AND isAuto = 0 GROUP BY ticketId) x ON x.id = m.id`,
      { ids: ticketIds }
    );
    return new Map(
      rows.map((r) => {
        const body = text(r.body);
        const plain = !body || body === '(photo)' ? 'Photo' : body.replace(/\s+/g, ' ').slice(0, 140);
        return [r.ticketId, { text: plain, mine: r.senderType === 'customer' }];
      })
    );
  });
}

// ─── staff ──────────────────────────────────────────────────────────────────

const ADDRESS_FIELDS = ['apartmentNumber', 'floor', 'hotelName', 'streetAddress', 'district', 'province', 'postalcode'];

/** One line, each part once (saved street lines often already hold the town and postcode). */
function addressLine(a) {
  if (!a) return null;
  const seen = new Set();
  const parts = ADDRESS_FIELDS.flatMap((f) => (text(a[f]) || '').split(','))
    .map((p) => p.trim())
    .filter((p) => p && !seen.has(p.toLowerCase()) && seen.add(p.toLowerCase()));
  return parts.join(', ') || null;
}

async function addressesOf(b) {
  const ids = [b.pickupAddresId, b.dropOffAddressId].filter(Boolean);
  if (!ids.length) return { collection: null, delivery: null };
  const rows = await models.addressDb.findAll({ where: { id: ids }, paranoid: false });
  const line = (id) => addressLine(rows.find((r) => r.id === id));
  return { collection: line(b.pickupAddresId), delivery: line(b.dropOffAddressId) };
}

async function preferencesOf(bookingId) {
  const rows = await select(
    `SELECT s.name AS service, pt.name AS type, pv.value, bp.preferenceInstruction AS note
       FROM bookingPreferences bp
       LEFT JOIN customerSelectedServices css ON css.id = bp.customerSelectedServiceId
       LEFT JOIN services s ON s.id = css.serviceId
       LEFT JOIN preferenceTypes pt ON pt.id = bp.preferenceTypeId
       LEFT JOIN preferenceValues pv ON pv.id = bp.preferenceValueId
      WHERE bp.bookingId = :id ORDER BY bp.id`,
    { id: bookingId }
  );
  return rows
    .map((r) => ({ service: text(r.service), type: text(r.type), value: text(r.value), note: text(r.note) }))
    .filter((r) => r.value || r.note);
}

async function serviceNotesOf(bookingId) {
  const rows = await select(
    `SELECT DISTINCT s.name AS service, css.serviceInstruction AS note
       FROM customerSelectedServices css LEFT JOIN services s ON s.id = css.serviceId
      WHERE css.bookingId = :id AND css.serviceInstruction IS NOT NULL AND TRIM(css.serviceInstruction) <> ''`,
    { id: bookingId }
  );
  return rows.map((r) => ({ service: text(r.service), note: text(r.note) }));
}

/** What became of an item put on hold, in plain words. */
function holdAnswer(h) {
  if (!isTrue(h.responseConformation)) return 'Waiting for the customer';
  return isTrue(h.customerResponse) ? 'Customer said: clean it' : "Customer said: don't clean it";
}

async function holdsOf(bookingId) {
  const rows = await select(
    `SELECT h.id, h.description, h.noOfItems, h.customerResponse, h.responseConformation, h.customerNote, h.respondedAt,
            h.resolvedAt, h.removedAmount, h.onHoldImg, h.createdAt, sc.name AS item, s.name AS service, o.option AS reason
       FROM OnHoldConfirmations h
       LEFT JOIN subCategories sc ON sc.id = h.subCategoryId
       LEFT JOIN services s ON s.id = h.serviceId
       LEFT JOIN onHoldOptions o ON o.id = h.onHoldOptionId
      WHERE h.bookingId = :id AND COALESCE(h.deleted, 0) = 0 ORDER BY h.id`,
    { id: bookingId }
  );
  return rows.map((h) => ({
    id: h.id,
    item: text(h.item) || text(h.service) || 'Item',
    qty: Number(h.noOfItems) || 1,
    reason: text(h.reason),
    description: text(h.description),
    answer: holdAnswer(h),
    waiting: !isTrue(h.responseConformation),
    customerNote: text(h.customerNote),
    respondedAt: h.respondedAt,
    removedAmount: num(h.removedAmount),
    photo: text(h.onHoldImg),
    at: h.createdAt,
  }));
}

async function cancellationOf(b) {
  if (catalog.orderStageOf(b.bookingStatusId) !== 'cancelled') return null;
  const row = await models.cancelBooking.findOne({ where: { bookingId: b.id }, order: [['id', 'DESC']] });
  if (!row) return null;
  return {
    reason: text(row.reasonText),
    at: row.createdAt,
    feeAmount: num(row.feeAmount),
    feeStatus: row.feeStatus || null,
    feeOwed: num(row.feeOwed),
    currency: row.feeCurrency || null,
  };
}

/** Everything the admin ticket page shows about the order beyond its basic panel. */
async function adminOrderExtras(b) {
  const [bill, addresses, preferences, serviceNotes, onHold, cancellation, currency] = await Promise.all([
    part('bill', null, () => billFor(b)),
    part('addresses', null, () => addressesOf(b)),
    part('preferences', [], () => preferencesOf(b.id)),
    part('service notes', [], () => serviceNotesOf(b.id)),
    part('on hold', [], () => holdsOf(b.id)),
    part('cancellation', null, () => cancellationOf(b)),
    part('currency', {}, () => currencyOfZone(b.zoneId)),
  ]);
  return {
    bill,
    addresses,
    preferences,
    serviceNotes,
    onHold,
    cancellation,
    currency: currency.currencyCode || null,
    driverNote: text(b.driverInstruction),
    collectionInstruction: text(b.driverInstructionOptions),
    deliveryInstruction: text(b.driverInstructionOptions1),
    totalBags: b.totalBags ?? null,
    frequency: text(b.frequency),
    rescheduledCount: Number(b.rescheduledCount) || 0,
    rescheduleReason: text(b.rescheduleReason),
    pickupAttempts: Number(b.pickupAttemptCount) || 0,
    deliveryAttempts: Number(b.deliveryAttemptCount) || 0,
    paymentFailure: text(b.lastPaymentFailureMessage) && b.autoChargeStatus !== 'succeeded'
      ? { message: text(b.lastPaymentFailureMessage), at: b.lastPaymentFailureAt }
      : null,
  };
}

module.exports = {
  customerOrderSummary,
  customerCompensation,
  customerCompensationJson,
  lastCustomerMessages,
  adminOrderExtras,
  addressLine,
  addressesOf,
  billFor,
  legsOf,
  refundedTotal,
  holdAnswer,
};
