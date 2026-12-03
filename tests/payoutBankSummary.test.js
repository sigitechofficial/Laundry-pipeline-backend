'use strict';

/**
 * Bank summary shown on the shop app's Bank Detail screen and the admin shop
 * page: read from Stripe Connect external accounts, never the full number.
 * Pure: Stripe is stubbed.
 *   node tests/payoutBankSummary.test.js
 */

const assert = require('assert');
const {
    formatSortCode,
    mapBankAccount,
    summarizeExternalAccounts,
    getConnectBankSummary,
    createBankManageLink,
} = require('../services/Agent/payoutBankSummary');

const ukBank = {
    id: 'ba_1',
    object: 'bank_account',
    bank_name: 'NATWEST',
    account_holder_name: 'Dec One Ltd',
    last4: '6789',
    routing_number: '108800',
    country: 'GB',
    currency: 'gbp',
    status: 'new',
    default_for_currency: true,
};

(async () => {
    assert.strictEqual(formatSortCode('108800'), '10-88-00');
    assert.strictEqual(formatSortCode('10-88-00'), '10-88-00');
    assert.strictEqual(formatSortCode(null), null);

    const mapped = mapBankAccount(ukBank);
    assert.deepStrictEqual(mapped, {
        id: 'ba_1',
        bankName: 'NATWEST',
        accountHolderName: 'Dec One Ltd',
        last4: '6789',
        sortCode: '10-88-00',
        country: 'GB',
        currency: 'GBP',
        status: 'new',
        statusLabel: 'Added',
        problem: false,
        isDefault: true,
    });
    assert.ok(!('account_number' in mapped), 'never a full account number');
    assert.strictEqual(mapBankAccount({ object: 'card', last4: '4242' }), null, 'cards are not banks');
    assert.strictEqual(mapBankAccount({ ...ukBank, status: 'errored' }).problem, true);

    const sum = summarizeExternalAccounts({
        data: [{ ...ukBank, id: 'ba_old', default_for_currency: false }, ukBank],
    });
    assert.strictEqual(sum.hasBankAccount, true);
    assert.strictEqual(sum.primary.id, 'ba_1', 'the default bank comes first');
    assert.deepStrictEqual(summarizeExternalAccounts({ data: [] }), {
        hasBankAccount: false, primary: null, bankAccounts: [],
    });

    // No Connect account: no Stripe call.
    let called = 0;
    const stripe = { accounts: { listExternalAccounts: async (id, q) => {
        called += 1;
        assert.strictEqual(id, 'acct_1');
        assert.deepStrictEqual(q, { object: 'bank_account', limit: 10 });
        return { data: [ukBank] };
    } } };
    assert.deepStrictEqual(await getConnectBankSummary(null, { stripe }), {
        hasBankAccount: false, primary: null, bankAccounts: [],
    });
    assert.strictEqual(called, 0);
    assert.strictEqual((await getConnectBankSummary('acct_1', { stripe })).primary.last4, '6789');

    // A Stripe failure never breaks the page.
    const failing = { accounts: { listExternalAccounts: async () => { throw new Error('boom'); } } };
    const origWarn = console.warn; console.warn = () => {};
    const failed = await getConnectBankSummary('acct_1', { stripe: failing });
    console.warn = origWarn;
    assert.strictEqual(failed.hasBankAccount, false);
    assert.ok(failed.error);

    // Change-bank link: Express dashboard login link, null when Stripe refuses.
    assert.strictEqual(await createBankManageLink(null, { stripe }), null);
    const linking = { accounts: { createLoginLink: async (id) => {
        assert.strictEqual(id, 'acct_1');
        return { url: 'https://connect.stripe.com/express/x' };
    } } };
    assert.strictEqual(await createBankManageLink('acct_1', { stripe: linking }),
        'https://connect.stripe.com/express/x');
    const refusing = { accounts: { createLoginLink: async () => { throw new Error('not onboarded'); } } };
    console.warn = () => {};
    assert.strictEqual(await createBankManageLink('acct_1', { stripe: refusing }), null);
    console.warn = origWarn;

    console.log('payoutBankSummary: all assertions passed');
})().catch((e) => { console.error(e); process.exit(1); });
