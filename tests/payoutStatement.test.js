'use strict';

const assert = require('assert');
const { buildPayoutStatement, mergeStripeMetadata } = require('../utils/payoutStatement');

const s = buildPayoutStatement({
    kind: 'admin_payout',
    shopName: 'Dec15 Shop',
    shopId: 89,
    ownerName: 'Muzna Agent',
    ownerEmail: 'owner@example.com',
    amount: 75.9,
    currency: 'gbp',
    walletId: 1234,
    adminName: 'Ops Admin',
    note: 'Weekly payout',
    statement: {
        periodFrom: '2026-12-11T10:00:00Z',
        periodTo: '2026-12-18T10:00:00Z',
        owedBefore: 100,
        cardEarnings: 400,
        cashEarnings: 50,
        tips: 0,
        customerFees: 0,
        cashDueToPlatform: 12.5,
        paidBefore: 224.1,
    },
});

assert.strictEqual(
    s.description,
    'Just Dry Cleans payout to Dec15 Shop · £75.90 for earnings 11 Dec 2026 – 18 Dec 2026 · PAY-1234'
);
assert.strictEqual(s.metadata['Amount paid'], '£75.90');
assert.strictEqual(s.metadata['Owed to shop before payout'], '£100.00');
assert.strictEqual(s.metadata['Owed to shop after payout'], '£24.10');
assert.strictEqual(s.metadata['Earnings period'], '11 Dec 2026 – 18 Dec 2026');
assert.strictEqual(s.metadata['Cash the shop owes platform'], '£12.50');
assert.strictEqual(s.metadata['Shop'], 'Dec15 Shop (shop #89)');
assert.strictEqual(s.metadata['Admin note'], 'Weekly payout');
assert.ok(!('Tips (all time)' in s.metadata), 'zero lines are left out');
for (const [k, v] of Object.entries(s.metadata)) {
    assert.ok(k.length <= 40, `key too long for Stripe: ${k}`);
    assert.ok(v.length <= 500);
}

// No statement: still a clear one-liner.
const bare = buildPayoutStatement({ kind: 'agent_withdrawal', shopName: 'A Shop', amount: 10, currency: 'GBP' });
assert.ok(bare.description.startsWith('Just Dry Cleans withdrawal to A Shop · £10.00 for earnings up to '));

// Merge keeps readable keys first and never passes 50 keys.
const many = {};
for (let i = 0; i < 60; i += 1) many[`k${i}`] = 'v';
const merged = mergeStripeMetadata({ 'Amount paid': '£1.00' }, many);
assert.strictEqual(Object.keys(merged).length, 50);
assert.strictEqual(Object.keys(merged)[0], 'Amount paid');

console.log('payoutStatement: all passed');
