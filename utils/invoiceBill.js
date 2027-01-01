'use strict';

/**
 * One customer bill for every screen (customer app, agent app, admin): the lines
 * from laundry to "Left to pay", in order, with their labels, plus a plain note
 * when the discount came out smaller than the offer. Built from a payment summary
 * (utils/invoicePaymentSummary.js) so the numbers are the same ones charged.
 */

const { requireCurrencyCode, requireCurrencySymbol } = require('./requireCurrency');

const round = (n) => Math.round((Number(n) || 0) * 100) / 100;
const money = (sym, n) => `${sym}${round(n).toFixed(2)}`;

/** What this order's own fees are called on its bill. */
const OWN_FEE_LABELS = {
  cancellation: 'Cancellation fee',
  no_show: 'Customer not available fee',
  reschedule: 'Reschedule fee',
  storage: 'Storage fee',
};

/** One line per kind of fee: [{ key, label, amount }]. */
function ownFeeLines(items) {
  const byType = new Map();
  for (const f of items) byType.set(f.feeType, round((byType.get(f.feeType) || 0) + Number(f.amount || 0)));
  return [...byType].map(([type, amount]) => ({ key: `${type}Fee`, label: OWN_FEE_LABELS[type] || 'Fee', amount }));
}

/**
 * The bill of a cancelled order: nothing was cleaned, so it only costs its fees.
 *   fees − paid at booking − paid on its own + given back = 0
 * @param {object} ps payment summary
 * @param {{ captured: boolean, creditReturned: number, byCancellation: number, byAdmin: number }} m
 *   captured = the booking payment was taken (not only held); byCancellation / byAdmin = card
 *   money given back by the cancellation and by a later admin refund
 * @returns {object|null} null when the recorded money does not add up (older orders): the
 *   caller then shows the normal bill instead of guessing
 */
function cancelledBill(ps, m, sym) {
  const isCash = ps.paymentType === 'cash';
  const fees = ps.outstandingFees?.collected ? ps.outstandingFees.items || [] : [];
  if (fees.some((f) => !f.fromThisOrder)) return null; // another order's fee was paid here
  if (ps.storageFee && round(ps.storageFee.paidWithThisOrder) + round(ps.storageFee.onThisBill) > 0) return null;
  if (isCash && ps.paymentState === 'fully_paid') return null; // the cash was collected

  const feeTotal = round(fees.reduce((s, f) => s + Number(f.amount || 0), 0));
  const booked = isCash ? 0 : round(ps.paidAtBooking?.totalPaid);
  const credit = Math.min(booked, round(ps.paidAtBooking?.creditUsed));
  const held = round(booked - credit);
  const paid = m.captured ? booked : 0;
  const card = m.captured ? held : 0;
  const creditReturned = m.captured ? round(m.creditReturned) : 0;
  // A balance paid after the booking (an order cancelled when it was already paid).
  const balance = isCash ? 0 : round(Math.max(0, round(ps.paidLater?.totalPaid) - feeTotal));
  // An admin refund gives the order's money back first, then the fees.
  const owedBack = round(Math.max(0, paid + balance - round(m.byCancellation) - creditReturned - feeTotal));
  const feesBack = round(Math.max(0, round(m.byAdmin) - owedBack));
  const orderBack = round(round(m.byCancellation) + round(m.byAdmin) - feesBack);
  const kept = round(paid + balance - orderBack - creditReturned);
  const paidAlone = round(feeTotal - kept); // the part of the fees charged on its own
  if (kept < -0.01 || paidAlone < -0.01 || feesBack > feeTotal + 0.01) return null;

  const lines = [];
  const add = (key, label, amount, sign = null, strong = false) => lines.push({ key, label, amount: round(amount), sign, strong });
  for (const f of ownFeeLines(fees)) add(f.key, f.label, f.amount);
  if (feesBack > 0) add('feesGivenBack', 'Fee given back', feesBack, '-');
  add('total', 'Total', feeTotal - feesBack, null, true);
  if (paid > 0 && credit > 0) add('creditAtBooking', 'Credit used at booking', credit, '-');
  if (card > 0) add('paidAtBooking', credit > 0 ? 'Paid by card at booking' : 'Paid at booking', card, '-');
  if (paidAlone + balance > 0) {
    const cash = !balance && fees.length > 0 && fees.every((f) => f.collectedVia === 'cash');
    add('paidLater', cash ? 'Paid in cash' : 'Paid by card', paidAlone + balance, '-');
  }
  const toCard = round(orderBack + feesBack);
  if (toCard > 0) add('refundedToCard', 'Refunded to card', toCard, '+');
  if (creditReturned > 0) add('creditReturned', 'Back in credit', creditReturned, '+');
  add('leftToPay', 'Left to pay', 0, null, true);

  const back = [
    toCard > 0 ? `${money(sym, toCard)} refunded to the card` : null,
    creditReturned > 0 ? `${money(sym, creditReturned)} back in credit` : null,
  ].filter(Boolean);
  const notes = [];
  if (toCard > 0) notes.push('A refund can take a few working days to reach the card.');
  if (!m.captured && held > 0) {
    notes.push(`The ${money(sym, held)} at booking was only held on the card, not taken.`);
  }
  return {
    lines,
    status: back.length ? back.join(', ') : feeTotal > 0 ? 'Nothing more to pay' : 'Nothing to pay',
    note: notes.length ? notes.join(' ') : null,
    cancelled: {
      fees: round(feeTotal - feesBack),
      paidAtBooking: paid,
      paidOnItsOwn: round(paidAlone + balance),
      refundedToCard: toCard,
      creditReturned,
    },
  };
}

/**
 * @param {object} ps payment summary (enriched or not); carries the booking's
 *   `currency` and `currencySymbol` (required, see invoicePaymentSummary)
 * @param {object} [facts]
 * @param {number} [facts.creditUsed] customer credit inside orderSummary.discount
 * @param {number|null} [facts.offerWorth] what the promotions were worth before the
 *   "never more than is still to pay" limit (null = not known for this order)
 * @param {number} [facts.promotionDiscount] what the promotions actually took off
 * @param {boolean} [facts.closed] the order was cancelled or refunded
 * @param {object|null} [facts.cancelled] money of a cancelled order (see cancelledBill)
 * @returns {{ currency: string, currencySymbol: string, lines: Array<{ key: string,
 *   label: string, amount: number, sign: '+'|'-'|null, strong: boolean }>,
 *   leftToPay: number, nothingToPay: boolean, status: string, note: string|null,
 *   offer: { worth: number, applied: number }|null, totals: { minimumTopUp: number,
 *   keptMinimum: number, beforeDiscount: number, afterDiscount: number } }}
 */
function buildInvoiceBill(ps = {}, facts = {}) {
  const currency = requireCurrencyCode(ps.currency, 'buildInvoiceBill');
  const sym = requireCurrencySymbol(ps.currencySymbol, 'buildInvoiceBill');
  const os = ps.orderSummary || {};
  const paid = ps.paidAtBooking || {};
  const isCash = ps.paymentType === 'cash';

  const laundry = round(os.laundrySubtotal ?? ps.laundrySubtotal);
  const serviceFee = round(os.serviceFee);
  const tip = round(os.driverTip);
  const allDiscounts = round(os.discount);
  const credit = Math.min(round(facts.creditUsed), allDiscounts);
  const discount = round(allDiscounts - credit);
  const paidAtBooking = isCash ? 0 : round(paid.totalPaid);
  // Card: the minimum order is paid at booking and kept when the laundry comes to
  // less (it is not refunded), so the summary has no top-up for it. Show the part
  // of the minimum that is kept as the top-up, so the bill adds up to what the
  // customer pays — never more than what was paid at booking above the total.
  const summaryTotalAfter = round(Math.max(0, round(os.totalOrderAmount) - allDiscounts));
  const prepaidTopUp = !isCash && !facts.closed && paidAtBooking > 0
    ? round(Math.max(0, Math.min(
        round(paid.minimumOrderPayment) - laundry - round(os.minimumAdjustment),
        paidAtBooking - summaryTotalAfter
      )))
    : 0;
  const topUp = round(round(os.minimumAdjustment) + prepaidTopUp);
  const totalBefore = round(round(os.totalOrderAmount) + prepaidTopUp);
  const totalAfter = round(summaryTotalAfter + prepaidTopUp);
  const paidLater = round(ps.paidLater?.totalPaid);
  const leftToPay = round(ps.amountDueNow);

  const lines = [];
  const add = (key, label, amount, sign = null, strong = false) => lines.push({ key, label, amount: round(amount), sign, strong });

  add('laundry', 'Laundry', laundry);
  if (topUp > 0) add('minimumTopUp', 'Minimum order top-up', topUp, '+');
  if (serviceFee > 0) add('serviceFee', 'Service fee', serviceFee);
  if (tip > 0) add('driverTip', 'Driver tip', tip);
  if (allDiscounts > 0) {
    add('totalBeforeDiscount', 'Total before discount', totalBefore, null, true);
    if (discount > 0) add('discount', 'Discount', discount, '-');
    if (credit > 0) add('credit', 'Credit used', credit, '-');
    add('totalAfterDiscount', 'Total after discount', totalAfter, null, true);
  } else {
    add('total', 'Total', totalBefore, null, true);
  }
  // Unpaid fees from the customer's earlier orders (cancellation / no-show / reschedule),
  // collected with this bill. Not part of this order's total.
  // This order's own missed-attempt fees ("Customer not available fee") get their own line,
  // with the calculation when there are several, e.g. "(2 × £10.00)".
  const na = ps.outstandingFees?.notAvailable;
  const notAvailable = na ? Math.min(round(na.total), round(ps.outstandingFees?.total)) : 0;
  // Other fees of this same order (e.g. a reschedule fee) are named, never "earlier orders".
  const ownOther = ownFeeLines((ps.outstandingFees?.items || []).filter((f) => f.fromThisOrder && f.feeType !== 'no_show'));
  const earlierFees = round(round(ps.outstandingFees?.total) - notAvailable - ownOther.reduce((s, f) => s + f.amount, 0));
  if (earlierFees > 0) {
    add('previousUnpaidFees', 'Unpaid fees from earlier orders', earlierFees, '+');
  }
  for (const f of ownOther) add(f.key, f.label, f.amount, '+');
  if (notAvailable > 0) {
    const count = Number(na.count) || 1;
    const calc = count > 1
      ? (na.unitAmount != null ? ` (${count} × ${money(sym, na.unitAmount)})` : ` (${count} missed attempts)`)
      : '';
    add('customerNotAvailableFee', `${na.label || 'Customer not available fee'}${calc}`, notAvailable, '+');
  }
  // This order's storage fee after a missed delivery (on this bill, or paid with it).
  const sf = ps.storageFee;
  // Paid part (inside "Paid") plus the part still on this bill (inside "Left to pay").
  const storage = sf ? round((Number(sf.paidWithThisOrder) || 0) + (Number(sf.onThisBill) || 0)) : 0;
  if (storage > 0) {
    const days = Number(sf.chargeableDays) || 0;
    add('storageFee', `Storage fee (${days} day${days === 1 ? '' : 's'})`, storage, '+');
  }
  // Customer credit pays its part of the booking payment first, the card the rest.
  const creditAtBooking = isCash ? 0 : Math.min(paidAtBooking, round(paid.creditUsed));
  const cardAtBooking = round(paidAtBooking - creditAtBooking);
  if (creditAtBooking > 0) add('creditAtBooking', 'Credit used at booking', creditAtBooking, '-');
  if (cardAtBooking > 0) {
    add('paidAtBooking', creditAtBooking > 0 ? 'Paid by card at booking' : 'Paid at booking', cardAtBooking, '-');
  }
  if (paidLater > 0) add('paidLater', ps.paidLater?.label || 'Paid', paidLater, '-');
  add('leftToPay', 'Left to pay', leftToPay, null, true);

  const nothingToPay = leftToPay <= 0.02;
  let status;
  if (!nothingToPay) status = `${money(sym, leftToPay)} still to pay`;
  else if (paidAtBooking + paidLater > 0 || isCash) status = 'Nothing more to pay';
  else status = 'Nothing to pay';

  const notes = [];
  const worth = facts.offerWorth == null ? null : round(facts.offerWorth);
  const applied = round(facts.promotionDiscount);
  const limited = worth != null && worth > applied + 0.01;
  // The part of the offer that money paid at booking already covered goes back when the order is
  // completed (issueDiscountCreditForBooking): to the card first, then to credit used at booking.
  // An offer bigger than the order is never paid out, and cash orders paid nothing before.
  const paidBefore = isCash ? 0 : round(paidAtBooking + paidLater);
  const back = limited && !facts.closed ? Math.min(round(worth - applied), paidBefore) : 0;
  const cardBack = Math.min(back, round(cardAtBooking + paidLater));
  const creditBack = round(Math.min(creditAtBooking, back - cardBack));
  const backParts = [
    cardBack > 0.009 ? `${money(sym, cardBack)} to your card` : null,
    creditBack > 0.009 ? `${money(sym, creditBack)} to your credit` : null,
  ].filter(Boolean);
  const toCredit = backParts.length
    ? ` The other ${money(sym, round(cardBack + creditBack))} was already paid, so it goes back when the order is completed: ${backParts.join(' and ')}.`
    : '';
  if (limited) {
    if (paidAtBooking > 0) {
      const parts = [
        round(paid.minimumOrderPayment) > 0 ? `minimum order ${money(sym, paid.minimumOrderPayment)}` : null,
        round(paid.serviceFee) > 0 ? `service fee ${money(sym, paid.serviceFee)}` : null,
        round(paid.driverTip) > 0 ? `driver tip ${money(sym, paid.driverTip)}` : null,
      ].filter(Boolean);
      const backTotal = round(cardBack + creditBack);
      const paidText = `${money(sym, paidAtBooking)} was already paid at booking${parts.length ? ` (${parts.join(' + ')})` : ''}`;
      if (backTotal > 0.009) {
        // The whole offer is the customer's: part off this bill, the rest back after completion.
        const lost = round(worth - applied - backTotal);
        notes.push(
          `Your ${money(sym, worth)} offer is applied. ` +
          (applied > 0.009 ? `${money(sym, applied)} comes off this bill. ` : '') +
          `${paidText}, so ${money(sym, backTotal)} of the offer goes back when the order is completed: ${backParts.join(' and ')}.` +
          (lost > 0.009 ? ` The other ${money(sym, lost)} is more than the order and is not kept as credit.` : '')
        );
      } else {
        notes.push(
          `This offer was worth ${money(sym, worth)}. A discount can only take off what is still to pay: ` +
          `${money(sym, paidAtBooking)} was paid at booking${parts.length ? ` (${parts.join(' + ')})` : ''}, ` +
          `so the discount is ${money(sym, applied)}.`
        );
      }
    } else {
      notes.push(
        `This offer was worth ${money(sym, worth)}, more than this bill, so the discount is ${money(sym, applied)} ` +
        `and covers what was left to pay. The rest of the offer is not kept as credit.${toCredit}`
      );
    }
  }
  // Not on a cancelled/refunded order: the cancellation decides what is refunded.
  if (!isCash && !facts.closed && !backParts.length && paidAtBooking > totalAfter + 0.01) {
    notes.push(
      `${money(sym, paidAtBooking)} was paid at booking, more than the ${money(sym, totalAfter)} total: ` +
      `the minimum order (${money(sym, paid.minimumOrderPayment)}) is the least an order costs, so the difference is not refunded.`
    );
  }

  const ended = facts.cancelled ? cancelledBill(ps, facts.cancelled, sym) : null;
  return {
    currency,
    currencySymbol: sym,
    lines: ended ? ended.lines : lines,
    leftToPay: ended ? 0 : leftToPay,
    nothingToPay: ended ? true : nothingToPay,
    status: ended ? ended.status : status,
    note: ended ? ended.note : notes.length ? notes.join(' ') : null,
    offer: !ended && worth != null && applied > 0 ? { worth, applied } : null,
    // Cancelled orders only: what the customer paid and got back.
    ...(ended ? { cancelled: ended.cancelled } : {}),
    // Totals as shown on the bill (top-up included), for admin money views.
    totals: {
      minimumTopUp: topUp,
      keptMinimum: prepaidTopUp,
      beforeDiscount: totalBefore,
      afterDiscount: totalAfter,
    },
  };
}

/** Recorded money of a cancelled order for cancelledBill; null when it cannot be read. */
async function readCancelledMoney(paymentSummary, bookingId) {
  try {
    const { booking: Booking } = require('../models');
    const [row, keptCredit, refunds] = await Promise.all([
      Booking.findByPk(bookingId, { attributes: ['id', 'paymentConfirmed'] }),
      require('../services/promotions/customerCreditService').prepaidOnBooking(bookingId),
      require('../services/payments/cancellationRefund').cardRefundsOf(bookingId),
    ]);
    const credit = round(paymentSummary.paidAtBooking?.creditUsed);
    return {
      captured: Boolean(row?.paymentConfirmed) && paymentSummary.paymentType !== 'cash',
      creditReturned: round(Math.max(0, credit - round(keptCredit?.amount))),
      ...refunds,
    };
  } catch (err) {
    console.warn(`[invoiceBill] booking ${bookingId}: cancelled money not read`, err?.message || err);
    return null;
  }
}

/**
 * Add `bill` to a booking's payment summary (new optional key; old apps ignore it).
 * Never throws: a summary without a bill is still a valid summary.
 *
 * @param {object} paymentSummary
 * @param {number|string} bookingId
 * @param {{ bookingStatusId?: number, creditSpent?: { amount: number } }} [known] facts the
 *   caller already read in this request and that cannot have changed since: the booking's
 *   status, and the credit spent on it (customerCreditService.spentOnBooking) when nothing
 *   re-priced the credit after it was read. Each is read here when not given.
 */
async function attachInvoiceBill(paymentSummary, bookingId, known = {}) {
  if (!paymentSummary || !bookingId) return paymentSummary;
  try {
    const { promotionRedemption: Redemption, booking: Booking, cancelBooking: CancelBooking } = require('../models');
    const { CANCELLED, REFUNDED } = require('../constants/bookingStatusIds');
    const credit = require('../services/promotions/customerCreditService');
    const [holds, spent, bookingRow, cancelCount] = await Promise.all([
      Redemption.findAll({
        where: { bookingId, status: ['RESERVED', 'COMMITTED'] },
        attributes: ['discountAmount', 'fullDiscountAmount'],
      }),
      known.creditSpent ? known.creditSpent : credit.spentOnBooking(bookingId),
      known.bookingStatusId != null
        ? { bookingStatusId: known.bookingStatusId }
        : Booking.findByPk(bookingId, { attributes: ['id', 'bookingStatusId'] }),
      CancelBooking.count({ where: { bookingId } }),
    ]);
    // Cancelled: by status, or by a cancel record (the agent cancel path sets status 13).
    const closed = [CANCELLED, REFUNDED].includes(Number(bookingRow?.bookingStatusId)) || cancelCount > 0;
    const wasCancelled = Number(bookingRow?.bookingStatusId) === CANCELLED || cancelCount > 0;
    const cancelled = wasCancelled ? await readCancelledMoney(paymentSummary, bookingId) : null;
    const priced = holds.filter((h) => h.discountAmount != null);
    const promotionDiscount = priced.reduce((s, h) => s + Number(h.discountAmount || 0), 0);
    // Worth is only known when every priced hold has it (priced after the column existed).
    const offerWorth = priced.length && priced.every((h) => h.fullDiscountAmount != null)
      ? priced.reduce((s, h) => s + Number(h.fullDiscountAmount), 0)
      : null;
    paymentSummary.bill = buildInvoiceBill(paymentSummary, {
      creditUsed: Number(spent?.amount) || 0,
      offerWorth,
      promotionDiscount,
      closed,
      cancelled,
    });
    // A fee kept from the booking payment is not a second payment (order history, admin).
    if (paymentSummary.bill.cancelled && paymentSummary.paidLater) {
      paymentSummary.paidLater = { ...paymentSummary.paidLater, totalPaid: paymentSummary.bill.cancelled.paidOnItsOwn };
    }
  } catch (err) {
    console.warn(`[invoiceBill] booking ${bookingId}: bill skipped`, err?.message || err);
  }
  return paymentSummary;
}

module.exports = { buildInvoiceBill, attachInvoiceBill };
