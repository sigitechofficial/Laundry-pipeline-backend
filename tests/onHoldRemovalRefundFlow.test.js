'use strict';

/**
 * refundOverpaymentAfterRemoval with the models, refund tool and wallet stubbed
 * (no database, no Stripe):
 *   node tests/onHoldRemovalRefundFlow.test.js
 */

const assert = require('assert');
const path = require('path');

function stub(rel, exportsObj) {
    const file = require.resolve(path.join(__dirname, '..', rel));
    require.cache[file] = { id: file, filename: file, loaded: true, exports: exportsObj };
}

let bookingRow;
let issued;
let charges;
let credited;
stub('models', {
    booking: { findByPk: async () => bookingRow },
    billingDetails: {},
});
stub('services/Admin/adminRefundService', {
    buildRefundPreview: async () => ({ charges }),
    issueRefund: async (bookingId, payload) => {
        issued.push({ bookingId, payload });
        return { refund: { id: 77 } };
    },
});
stub('services/Agent/agentWalletService', {
    getNetCommissionForBooking: async () => credited,
});

const { refundOverpaymentAfterRemoval } = require('../services/Agent/onHoldRemovalRefundService');
const summary = { orderSummary: { totalOrderAmount: 57, discount: 0 }, paidAtBooking: { totalPaid: 22 } };

(async () => {
    // Card, pickup 22 + balance 63 held, order now 57: 28 back; shop was credited 40, earns 30 now.
    bookingRow = { id: 5, paymentType: 'card', billingDetail: { agentEarning: 30 } };
    charges = [
        { kind: 'pickup_prepaid', channel: 'card', refundable: 22 },
        { kind: 'invoice_charge', channel: 'card', refundable: 63 },
        { kind: 'extra_tip', channel: 'card', refundable: 5 },
    ];
    credited = 40;
    issued = [];
    let r = await refundOverpaymentAfterRemoval(5, { holdIds: [12, 11], summary });
    assert.strictEqual(r.refunded, 28);
    assert.strictEqual(issued.length, 1);
    const p = issued[0].payload;
    assert.strictEqual(p.amount, 28);
    assert.strictEqual(p.repriced, true);
    assert.strictEqual(p.commissionClawback, 10);
    assert.strictEqual(p.idempotencyKey, 'onhold-removal-5-11-12');
    assert.ok(/returned uncleaned/.test(p.reason));

    // Shop not credited yet: nothing to claw back (it is credited on the new amount later).
    credited = 0;
    issued = [];
    await refundOverpaymentAfterRemoval(5, { holdIds: [11], summary });
    assert.strictEqual(issued[0].payload.commissionClawback, 0);

    // Only the pickup captured: nothing back.
    charges = [{ kind: 'pickup_prepaid', channel: 'card', refundable: 22 }];
    issued = [];
    r = await refundOverpaymentAfterRemoval(5, { holdIds: [11], summary });
    assert.strictEqual(r.skipped, 'nothing_overpaid');
    assert.strictEqual(issued.length, 0);

    // Cash order: never refunds.
    bookingRow = { id: 6, paymentType: 'cash', billingDetail: {} };
    r = await refundOverpaymentAfterRemoval(6, { holdIds: [1], summary });
    assert.strictEqual(r.skipped, 'not_card');

    // A failure is returned, never thrown (the removal stays done).
    bookingRow = { id: 7, paymentType: 'card', billingDetail: {} };
    charges = [{ kind: 'pickup_prepaid', channel: 'card', refundable: 100 }];
    stub('services/Admin/adminRefundService', {
        buildRefundPreview: async () => ({ charges }),
        issueRefund: async () => { throw new Error('Stripe down'); },
    });
    r = await refundOverpaymentAfterRemoval(7, { holdIds: [1], summary });
    assert.strictEqual(r.error, 'Stripe down');

    console.log('onHoldRemovalRefundFlow.test.js: ok');
})().catch((e) => {
    console.error(e);
    process.exit(1);
});
