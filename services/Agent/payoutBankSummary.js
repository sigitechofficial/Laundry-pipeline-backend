'use strict';

/**
 * Read-only summary of the bank account a shop added in Stripe Connect
 * onboarding, for the shop app's Bank Detail screen and the admin shop page.
 *
 * Bank details live in Stripe only (Laundry stores none). Stripe never returns
 * the full account number, so this shows what Stripe gives: bank name, holder
 * name, sort code (UK `routing_number`), the last 4 digits and its status.
 *
 * Additive: it does not change the existing Stripe Connect flow (onboarding,
 * status checks, transfers); it only lists the account's external bank accounts.
 */

require('dotenv').config();

let defaultStripe = null;
function stripeClient() {
    if (!defaultStripe) defaultStripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
    return defaultStripe;
}

/** "108800" -> "10-88-00"; anything else is returned as given (or null). */
function formatSortCode(routingNumber) {
    if (!routingNumber) return null;
    const digits = String(routingNumber).replace(/\D/g, '');
    if (digits.length === 6) return `${digits.slice(0, 2)}-${digits.slice(2, 4)}-${digits.slice(4)}`;
    return String(routingNumber);
}

/** Stripe bank status -> a word for people. */
const STATUS_LABEL = {
    new: 'Added',
    validated: 'Validated',
    verified: 'Verified',
    verification_failed: 'Verification failed',
    errored: 'Payouts failed',
};

/** One Stripe `bank_account` external account -> the fields we show. */
function mapBankAccount(ba) {
    if (!ba || ba.object !== 'bank_account') return null;
    const status = ba.status || 'new';
    return {
        id: ba.id,
        bankName: ba.bank_name || null,
        accountHolderName: ba.account_holder_name || null,
        last4: ba.last4 || null,
        sortCode: formatSortCode(ba.routing_number),
        country: ba.country ? String(ba.country).toUpperCase() : null,
        currency: ba.currency ? String(ba.currency).toUpperCase() : null,
        status,
        statusLabel: STATUS_LABEL[status] || status,
        problem: status === 'verification_failed' || status === 'errored',
        isDefault: Boolean(ba.default_for_currency),
    };
}

/** Stripe list response -> { hasBankAccount, primary, bankAccounts }. */
function summarizeExternalAccounts(list) {
    const bankAccounts = (list?.data || []).map(mapBankAccount).filter(Boolean);
    bankAccounts.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
    return {
        hasBankAccount: bankAccounts.length > 0,
        primary: bankAccounts[0] || null,
        bankAccounts,
    };
}

const EMPTY = Object.freeze({ hasBankAccount: false, primary: null, bankAccounts: [] });

/**
 * Bank summary for a Connect account. Never throws: a Stripe failure comes back
 * as { ...EMPTY, error } so the payout page still loads.
 */
async function getConnectBankSummary(connectAccountId, { stripe = null } = {}) {
    if (!connectAccountId) return { ...EMPTY };
    try {
        const client = stripe || stripeClient();
        const list = await client.accounts.listExternalAccounts(connectAccountId, {
            object: 'bank_account',
            limit: 10,
        });
        return summarizeExternalAccounts(list);
    } catch (err) {
        console.warn(`[payout-bank] Stripe external accounts failed for ${connectAccountId}:`, err.message);
        return { ...EMPTY, error: 'Could not load bank details from Stripe' };
    }
}

/**
 * One-time link to the shop's Stripe Express Dashboard, where a shop that has
 * finished onboarding changes its bank. Stripe makes these only for accounts
 * that finished onboarding; otherwise (or on any Stripe error) this returns
 * null and the app uses the existing onboarding link instead. Never throws.
 */
async function createBankManageLink(connectAccountId, { stripe = null } = {}) {
    if (!connectAccountId) return null;
    try {
        const client = stripe || stripeClient();
        const link = await client.accounts.createLoginLink(connectAccountId);
        return link && link.url ? link.url : null;
    } catch (err) {
        console.warn(`[payout-bank] Stripe login link failed for ${connectAccountId}:`, err.message);
        return null;
    }
}

module.exports = {
    createBankManageLink,
    formatSortCode,
    mapBankAccount,
    summarizeExternalAccounts,
    getConnectBankSummary,
};
