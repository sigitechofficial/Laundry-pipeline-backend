'use strict';

/**
 * Local DB proof for the admin "Missed pickup refunds" catch-up
 * (services/Admin/missedPickupRefundService.js). Needs config/config.json + the local MySQL;
 * never calls Stripe, push or email (the helpers are replaced before the services load).
 *
 *   node tests/missedPickupRefund.integration.test.js
 *
 * Creates bookings cloned from a local card booking (orderTrackId FU-TEST-*), checks:
 *   - detection: exhausted-pickup cancellations with card money are listed; a customer
 *     cancellation and a cash order are not;
 *   - settle once refunds paid − fee and writes the audit row (admin id);
 *   - a second settle is a no-op (no second Stripe refund);
 *   - a no-show fee charged on its own before the ledger (found in Stripe) → full refund;
 *   - hold only → hold released;
 *   - Stripe unreadable → nothing refunded, row "failed", still listed;
 *   - two admins at once → one refund.
 * Everything it created is deleted at the end.
 */

const assert = require('assert/strict');

// ── Stubs: installed before any service reads them ──────────────────────────────────────
const stripe = require('../controllers/stripe');
const calls = { refund: [], cancel: [], charge: [], list: 0 };
let stripeIntents = [];
let intentStatus = {};
stripe.refundPaymentIntent = async (pi, amount, opts) => {
    calls.refund.push({ pi, amount, key: opts?.idempotencyKey });
    return { id: `re_${pi}`, status: 'succeeded', amount: Math.round(amount * 100) };
};
stripe.getIntent = async (pi) => ({ id: pi, status: intentStatus[pi] || 'succeeded' });
stripe.cancelPaymentIntent = async (pi) => {
    calls.cancel.push(pi);
    intentStatus[pi] = 'canceled';
    return { id: pi, status: 'canceled' };
};
stripe.chargeOffSession = async (...args) => {
    calls.charge.push(args);
    throw new Error('must not charge in the catch-up');
};
stripe.listPaymentIntentsForCustomer = async () => {
    calls.list += 1;
    return stripeIntents;
};
const notification = require('../utils/notification');
const pushes = [];
notification.sendNotification = async (userId, title, body, data) => {
    pushes.push({ userId, title, body, data });
    return { sent: true };
};
const mail = require('../helper/zeptomailApi');
mail.sendEmailViaAPI = async () => ({ ok: true });

const db = require('../models');
const service = require('../services/Admin/missedPickupRefundService');

const TAG = 'FU-TEST';
const created = { bookings: [], attempts: [] };

async function makeBooking(template, billingTemplate, { n, paymentType = 'card', paymentConfirmed = true, pi }) {
    const row = { ...template };
    delete row.id;
    Object.assign(row, {
        orderTrackId: `${TAG}-${n}`,
        bookingStatusId: 19,
        paymentType,
        paymentConfirmed,
        paymentIntentId: pi,
        pickupPaymentIntentId: null,
        pickupAttemptCount: 3,
        maxPickupAttempts: 3,
        laundryShopId: null,
        adminAssignedShopId: null,
        orderAmount: 25,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
    });
    const b = await db.booking.create(row, { hooks: false });
    created.bookings.push(b.id);
    const bill = { ...billingTemplate };
    delete bill.id;
    Object.assign(bill, { bookingId: b.id, upfrontAmount: 20, serviceCharge: 5, total: 25, createdAt: new Date(), updatedAt: new Date() });
    await db.billingDetails.create(bill, { hooks: false });
    const attempt = await db.bookingAttempt.create({
        bookingId: b.id,
        attemptType: 'pickup',
        attemptNumber: 3,
        status: 'failed',
        arrivedAt: new Date(),
        failedAt: new Date(),
        feeAmount: 10,
        feeCurrency: 'GBP',
        feeWaived: false,
    });
    created.attempts.push(attempt.id);
    return { b, attempt };
}

async function cleanup() {
    const ids = created.bookings;
    if (!ids.length) return;
    const fees = await db.customerOutstandingFee.findAll({ where: { sourceBookingId: ids }, attributes: ['id'], raw: true }).catch(() => []);
    if (fees.length) await db.customerOutstandingFeeEvent.destroy({ where: { feeId: fees.map((f) => f.id) } });
    await db.customerOutstandingFee.destroy({ where: { sourceBookingId: ids } }).catch(() => {});
    await db.wallet.destroy({ where: { bookingId: ids }, force: true });
    await db.missedPickupSettlement.destroy({ where: { bookingId: ids } });
    await db.cancelBooking.destroy({ where: { bookingId: ids } });
    await db.bookingAttempt.destroy({ where: { bookingId: ids } });
    await db.billingDetails.destroy({ where: { bookingId: ids }, force: true });
    await db.booking.destroy({ where: { id: ids }, force: true });
}

async function listedIds() {
    const data = await service.list({ search: TAG, limit: 200 });
    return new Map(data.rows.map((r) => [r.bookingId, r]));
}

async function main() {
    const billingTemplate = await db.billingDetails.findOne({
        include: [{ model: db.booking, as: 'booking', required: true, where: { paymentType: 'card' }, attributes: [] }],
        order: [['id', 'DESC']],
        raw: true,
    });
    assert.ok(billingTemplate, 'needs one local card booking with a bill to clone');
    for (const k of Object.keys(billingTemplate)) if (k.includes('.')) delete billingTemplate[k];
    const template = await db.booking.findOne({ where: { id: billingTemplate.bookingId }, raw: true });
    const admin = await db.users.findOne({ where: { classifiedAsId: null }, attributes: ['id'], raw: true }).catch(() => null);
    const adminId = admin?.id || 1;

    const A = await makeBooking(template, billingTemplate, { n: 'A', pi: `pi_${TAG}_A` }); // legacy, fee unknown
    const B = await makeBooking(template, billingTemplate, { n: 'B', pi: `pi_${TAG}_B` }); // fee charged on its own
    const C = await makeBooking(template, billingTemplate, { n: 'C', paymentConfirmed: false, pi: `pi_${TAG}_C` }); // hold
    const D = await makeBooking(template, billingTemplate, { n: 'D', pi: `pi_${TAG}_D` }); // customer cancel
    const E = await makeBooking(template, billingTemplate, { n: 'E', paymentType: 'cash', pi: `pi_${TAG}_E` }); // cash
    const F = await makeBooking(template, billingTemplate, { n: 'F', pi: `pi_${TAG}_F` }); // Stripe unreadable
    const G = await makeBooking(template, billingTemplate, { n: 'G', pi: `pi_${TAG}_G` }); // two admins at once
    await db.cancelBooking.create({ bookingId: D.b.id, reasonText: `${TAG} customer cancel`, userId: template.customerId, feeAmount: 0 });
    intentStatus[C.b.paymentIntentId] = 'requires_capture';

    // ── Detection ──
    let listed = await listedIds();
    for (const x of [A, B, C, F, G]) assert.ok(listed.has(x.b.id), `booking ${x.b.orderTrackId} is listed`);
    assert.ok(!listed.has(D.b.id), 'customer cancellation is not listed');
    assert.ok(!listed.has(E.b.id), 'cash order is not listed');
    const rowA = listed.get(A.b.id);
    assert.equal(rowA.paidAmount, 25);
    assert.equal(rowA.feeAmount, 10);
    assert.equal(rowA.refundAmount, 15);
    assert.equal(rowA.feeStatus, 'unknown');
    assert.equal(rowA.holdOnly, false);
    assert.equal(rowA.currency, 'GBP');
    assert.equal(listed.get(C.b.id).holdOnly, true);
    console.log('  detection ok');

    // ── A: settle once, refund 25 − 10 ──
    stripeIntents = [{ id: A.b.paymentIntentId, status: 'succeeded', metadata: { chargeType: 'pickup', bookingId: String(A.b.id) } }];
    const r1 = await service.settle({ bookingId: A.b.id, adminUserId: adminId });
    assert.equal(r1.alreadySettled, false);
    assert.equal(r1.settlement.status, 'succeeded');
    assert.equal(Number(r1.settlement.refundAmount), 15);
    assert.equal(Number(r1.settlement.feeRetained), 10);
    assert.equal(r1.settlement.actorUserId, adminId);
    assert.equal(r1.settlement.source, 'admin');
    assert.deepEqual(calls.refund.map((c) => [c.pi, c.amount]), [[A.b.paymentIntentId, 15]]);
    assert.equal(calls.charge.length, 0, 'never charges a fee in the catch-up');
    const refundWallet = await db.wallet.findOne({ where: { bookingId: A.b.id, referenceType: 'customer_refund' }, raw: true });
    assert.equal(Number(refundWallet.amount), 15);
    assert.ok(pushes.some((p) => p.userId === A.b.customerId && /£?15\.00 has been refunded/.test(p.body)), 'customer told');
    // ── second call: no-op ──
    const r2 = await service.settle({ bookingId: A.b.id, adminUserId: adminId });
    assert.equal(r2.alreadySettled, true);
    assert.equal(calls.refund.length, 1, 'no second refund');
    listed = await listedIds();
    assert.ok(!listed.has(A.b.id), 'settled order leaves the list');
    console.log('  settle once + second call no-op ok');

    // ── B: fee was charged on its own before the ledger → full refund ──
    stripeIntents = [
        { id: B.b.paymentIntentId, status: 'succeeded', metadata: { chargeType: 'pickup', bookingId: String(B.b.id) } },
        { id: `pi_${TAG}_Bfee`, status: 'succeeded', metadata: { chargeType: 'no_show_fee', bookingId: String(B.b.id), attemptType: 'pickup', attemptId: String(B.attempt.id) } },
    ];
    const rb = await service.settle({ bookingId: B.b.id, adminUserId: adminId });
    assert.equal(Number(rb.settlement.refundAmount), 25);
    assert.equal(Number(rb.settlement.feeRetained), 0);
    assert.equal(rb.settlement.feeTakenSeparately, true);
    console.log('  fee charged separately → full refund ok');

    // ── C: hold only → released ──
    const rc = await service.settle({ bookingId: C.b.id, adminUserId: adminId });
    assert.equal(rc.settlement.holdReleased, true);
    assert.equal(Number(rc.settlement.refundAmount), 0);
    assert.deepEqual(calls.cancel, [C.b.paymentIntentId]);
    console.log('  hold released ok');

    // ── Not eligible ──
    await assert.rejects(() => service.settle({ bookingId: D.b.id, adminUserId: adminId }), /not an unsettled cancellation/);
    await assert.rejects(() => service.settle({ bookingId: E.b.id, adminUserId: adminId }), /not an unsettled cancellation/);
    // Zone staff of another zone cannot see it.
    await assert.rejects(() => service.settle({ bookingId: F.b.id, adminUserId: adminId, scopedZoneId: Number(F.b.zoneId) + 999 }), /not found/i);

    // ── F: Stripe unreadable (own payment not in the list) → nothing refunded, retry possible ──
    stripeIntents = [];
    const refundsBefore = calls.refund.length;
    await assert.rejects(() => service.settle({ bookingId: F.b.id, adminUserId: adminId }), /Could not check Stripe/);
    assert.equal(calls.refund.length, refundsBefore);
    const fRow = await db.missedPickupSettlement.findOne({ where: { bookingId: F.b.id }, raw: true });
    assert.equal(fRow.status, 'failed');
    listed = await listedIds();
    assert.equal(listed.get(F.b.id)?.lastAttempt?.status, 'failed');
    stripeIntents = [{ id: F.b.paymentIntentId, status: 'succeeded', metadata: {} }];
    const rf = await service.settle({ bookingId: F.b.id, adminUserId: adminId });
    assert.equal(Number(rf.settlement.refundAmount), 15, 'retry after a failure works');
    console.log('  Stripe unreadable → failed, retry ok');

    // ── G: two admins at once → one refund ──
    stripeIntents = [{ id: G.b.paymentIntentId, status: 'succeeded', metadata: {} }];
    const before = calls.refund.length;
    const both = await Promise.allSettled([
        service.settle({ bookingId: G.b.id, adminUserId: adminId }),
        service.settle({ bookingId: G.b.id, adminUserId: adminId }),
    ]);
    assert.equal(calls.refund.length - before, 1, 'only one refund');
    assert.ok(both.some((x) => x.status === 'fulfilled' && x.value.settlement?.status === 'succeeded'));
    console.log('  concurrent settle → one refund ok');

    console.log('missedPickupRefund.integration.test.js: all assertions passed');
}

main()
    .then(async () => {
        await cleanup();
        await db.sequelize.close();
        process.exit(0);
    })
    .catch(async (err) => {
        console.error(err);
        await cleanup().catch((e) => console.error('cleanup failed', e));
        await db.sequelize.close().catch(() => {});
        process.exit(1);
    });
