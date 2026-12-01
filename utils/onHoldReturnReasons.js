'use strict';

/**
 * Why a customer chose not to have an on-hold item cleaned ("Return it
 * uncleaned"). The customer app shows these labels; the shop and admins see the
 * label with the customer's note. Codes are stored (OnHoldConfirmations.returnReasonCode).
 */
const RETURN_REASONS = Object.freeze({
    risk_too_high: "I don't want to risk damage",
    valuable_or_sentimental: "It's valuable or sentimental",
    clean_elsewhere: "I'll get it cleaned elsewhere",
    not_needed_now: "I don't need it cleaned now",
    other: 'Other (see note)',
});

const NOTE_MAX = 500;

function returnReasonLabel(code) {
    return code && RETURN_REASONS[code] ? RETURN_REASONS[code] : null;
}

/**
 * Checks one answer. Returns { code, note } to store, or throws a message.
 * Keeping the item clears the reason. A return without a reason is accepted
 * (older apps send none). "other" needs a note.
 */
function cleanReturnReason({ keep, code, note }) {
    const n = typeof note === 'string' ? note.trim().slice(0, NOTE_MAX) : '';
    if (keep) return { code: null, note: n || null };
    if (code === undefined || code === null || code === '') return { code: null, note: n || null };
    if (!Object.prototype.hasOwnProperty.call(RETURN_REASONS, code)) {
        throw new Error(`returnReason must be one of: ${Object.keys(RETURN_REASONS).join(', ')}`);
    }
    if (code === 'other' && !n) throw new Error('Please say why in a note when the reason is Other');
    return { code, note: n || null };
}

module.exports = { RETURN_REASONS, NOTE_MAX, returnReasonLabel, cleanReturnReason };
