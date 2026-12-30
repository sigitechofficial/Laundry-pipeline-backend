'use strict';

/**
 * Plain-English details for a shop payout on Stripe.
 *
 * Stripe shows two records for one payout: the transfer (tr_…) on the
 * platform account and the payment (py_…) that lands on the shop's connected
 * account. Both get the same readable description and metadata, so whoever
 * opens either one can see who was paid, how much, for which period, what the
 * shop was owed before and after, who sent it and why.
 *
 * Stripe limits: description ≤ 1000 chars (we keep it short), metadata ≤ 50
 * keys, key ≤ 40 chars, value ≤ 500 chars.
 */

const STRIPE_METADATA_MAX_KEYS = 50;

function money(amount, currency) {
    const n = Number(amount);
    if (!Number.isFinite(n)) return null;
    const code = String(currency || '').toUpperCase();
    try {
        return new Intl.NumberFormat('en-GB', { style: 'currency', currency: code || 'GBP' }).format(n);
    } catch {
        return `${code} ${n.toFixed(2)}`.trim();
    }
}

function day(value, timeZone = 'Europe/London') {
    if (!value) return null;
    const d = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(d.getTime())) return null;
    return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone }).format(d);
}

function payoutReference(walletId) {
    return walletId ? `PAY-${walletId}` : null;
}

/**
 * @param {object} p
 * @param {'admin_payout'|'agent_withdrawal'} p.kind
 * @param {string} p.shopName
 * @param {number|string} [p.shopId]
 * @param {string} [p.ownerName]
 * @param {string} [p.ownerEmail]
 * @param {number} p.amount
 * @param {string} p.currency ISO code
 * @param {number} [p.walletId]
 * @param {string} [p.adminName]
 * @param {string} [p.note]
 * @param {object} [p.statement] numbers from the shop's wallet summary before the payout
 * @param {Date|string} [p.statement.periodFrom] last payout (or first earning) date
 * @param {Date|string} [p.statement.periodTo]
 * @param {number} [p.statement.owedBefore]
 * @param {number} [p.statement.cardEarnings]
 * @param {number} [p.statement.cashEarnings]
 * @param {number} [p.statement.tips]
 * @param {number} [p.statement.customerFees]
 * @param {number} [p.statement.cardFees] Stripe fees the shop paid
 * @param {number} [p.statement.cashDueToPlatform]
 * @param {number} [p.statement.paidBefore]
 * @param {string} [p.timeZone]
 * @returns {{ description: string, metadata: Record<string,string> }}
 */
function buildPayoutStatement(p) {
    const cur = p.currency;
    const s = p.statement || {};
    const ref = payoutReference(p.walletId);
    const from = day(s.periodFrom, p.timeZone);
    const to = day(s.periodTo || new Date(), p.timeZone);
    const period = from && to ? (from === to ? from : `${from} – ${to}`) : to;
    const kindLabel = p.kind === 'agent_withdrawal' ? 'Withdrawal' : 'Payout';
    const owedBefore = Number(s.owedBefore);
    const owedAfter = Number.isFinite(owedBefore)
        ? Math.max(0, Number((owedBefore - Number(p.amount)).toFixed(2)))
        : null;

    const description = [
        `Just Dry Cleans ${kindLabel.toLowerCase()} to ${p.shopName}`,
        `${money(p.amount, cur)}${period ? ` for earnings ${from ? '' : 'up to '}${period}` : ''}`,
        ref,
    ]
        .filter(Boolean)
        .join(' · ');

    const rows = [
        ['Payment type', p.kind === 'agent_withdrawal' ? 'Shop withdrawal request (approved by admin)' : 'Shop earnings payout (sent by admin)'],
        ['Payout reference', ref],
        ['Shop', p.shopId ? `${p.shopName} (shop #${p.shopId})` : p.shopName],
        ['Shop owner', p.ownerEmail ? `${p.ownerName || ''} <${p.ownerEmail}>`.trim() : p.ownerName],
        ['Amount paid', money(p.amount, cur)],
        ['Currency', String(cur || '').toUpperCase()],
        ['Earnings period', period],
        ['Owed to shop before payout', Number.isFinite(owedBefore) ? money(owedBefore, cur) : null],
        ['Owed to shop after payout', owedAfter != null ? money(owedAfter, cur) : null],
        ['Card order earnings (all time)', s.cardEarnings != null ? money(s.cardEarnings, cur) : null],
        ['Cash order earnings (all time)', s.cashEarnings != null ? money(s.cashEarnings, cur) : null],
        ['Tips (all time)', s.tips ? money(s.tips, cur) : null],
        ['Card processing fees (all time)', s.cardFees ? money(-s.cardFees, cur) : null],
        ['Customer fees owed to shop', s.customerFees ? money(s.customerFees, cur) : null],
        ['Cash the shop owes platform', s.cashDueToPlatform ? money(s.cashDueToPlatform, cur) : null],
        ['Paid to shop before this', s.paidBefore != null ? money(s.paidBefore, cur) : null],
        ['Sent by', p.adminName],
        ['Admin note', p.note ? String(p.note).trim() : null],
    ];

    const metadata = {};
    for (const [key, value] of rows) {
        if (value === null || value === undefined || value === '') continue;
        metadata[key.slice(0, 40)] = String(value).slice(0, 500);
    }
    return { description: description.slice(0, 500), metadata };
}

/** Readable keys first, then the machine keys, capped at Stripe's 50. */
function mergeStripeMetadata(readable, machine) {
    const out = {};
    for (const source of [readable || {}, machine || {}]) {
        for (const [key, value] of Object.entries(source)) {
            if (value === null || value === undefined || value === '') continue;
            if (Object.keys(out).length >= STRIPE_METADATA_MAX_KEYS) return out;
            const k = String(key).slice(0, 40);
            if (!(k in out)) out[k] = String(value).slice(0, 500);
        }
    }
    return out;
}

module.exports = { buildPayoutStatement, mergeStripeMetadata, payoutReference, money, day };
