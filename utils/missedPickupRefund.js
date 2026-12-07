'use strict';

/**
 * Pure rules for the admin "Missed pickup refunds" list (services/Admin/missedPickupRefundService.js).
 * No database: unit-tested in utils/missedPickupRefund.test.js.
 */

const round = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * What the list shows for one order (pure).
 * @param {object} p
 * @param {boolean} p.paymentConfirmed card payment captured (else only a hold)
 * @param {number} p.prepaid amount captured / held
 * @param {number} p.fee no-show fee of the last pickup attempt (0 when waived)
 * @param {string} p.feeCurrency
 * @param {string} p.bookingCurrency
 * @param {number|null} p.keptAmount ledger row −attemptId (fee kept from the payment)
 * @param {boolean} p.separateRecorded ledger row +attemptId (fee charged / owed on its own)
 */
function describeSettlement({ paymentConfirmed, prepaid, fee, feeCurrency, bookingCurrency, keptAmount = null, separateRecorded = false }) {
    const paid = round(prepaid);
    const feeAmount = round(fee);
    const holdOnly = !paymentConfirmed;
    let feeStatus;
    let feeKept;
    if (keptAmount != null) {
        feeStatus = 'kept';
        feeKept = round(keptAmount);
    } else if (separateRecorded) {
        feeStatus = 'separate';
        feeKept = 0;
    } else if (feeAmount > 0) {
        feeStatus = 'unknown';
        feeKept = feeCurrency && bookingCurrency && feeCurrency !== bookingCurrency ? 0 : Math.min(paid, feeAmount);
    } else {
        feeStatus = 'none';
        feeKept = 0;
    }
    return {
        holdOnly,
        paidAmount: holdOnly ? 0 : paid,
        holdAmount: holdOnly ? paid : 0,
        feeAmount,
        feeStatus,
        feeKept: holdOnly ? 0 : round(feeKept),
        refundAmount: holdOnly ? 0 : Math.max(0, round(paid - feeKept)),
        // An unknown fee may turn out to be charged on its own: the whole payment is refunded then.
        refundIfFeeChargedSeparately: holdOnly ? 0 : paid,
    };
}

/**
 * A successful no-show charge for this booking's pickup attempt among the customer's Stripe
 * payments (pure). Old charges may lack attemptId: any pickup no-show charge of the booking counts.
 */
function findSeparateNoShowCharge(intents, { bookingId, attemptId }) {
    return (Array.isArray(intents) ? intents : []).find((pi) => {
        const m = pi?.metadata || {};
        if (pi?.status !== 'succeeded') return false;
        if (String(m.chargeType || '').toLowerCase() !== 'no_show_fee') return false;
        if (String(m.bookingId || '') !== String(bookingId)) return false;
        if (m.attemptType && String(m.attemptType) !== 'pickup') return false;
        if (m.attemptId && attemptId && String(m.attemptId) !== String(attemptId)) return false;
        return true;
    }) || null;
}

module.exports = { describeSettlement, findSeparateNoShowCharge, round };
