'use strict';

/**
 * Recurring series tip on the order being looked at
 * (services/Customer/recurringTipService.js):
 * - the series' first order (not auto-created) gets the tip while its bill is open;
 * - delivered / closed, invoiced or paid orders are skipped with a reason, and
 *   the message says the tip applies from the next order ("Add extra tip");
 * - a card order already held / charged keeps its tip when the new one is lower
 *   (the plan still saves the lower tip for the next orders);
 * - a raise on a held / charged card order keeps the prepaid tip = what was
 *   charged, so the invoice collects the difference.
 *   node tests/recurringTipCurrentOrder.test.js
 */

const assert = require('assert');

// No database in CI: stand-in models.
const models = require('./helpers/stubModels')();
const svc = require('../services/Customer/recurringTipService');
const { buildPaymentSummary } = require('../utils/invoicePaymentSummary');

// ── Pure rules ─────────────────────────────────────────────────────────────
assert.strictEqual(svc.tipBlockReason({ bookingStatusId: 1, invoiceStatus: 'none', paymentStatus: 'Pending' }), null);
assert.strictEqual(svc.tipBlockReason({ bookingStatusId: 11, invoiceStatus: 'draft', paymentStatus: 'Pending' }), null,
    'a draft invoice is still open');
assert.strictEqual(svc.tipBlockReason({ bookingStatusId: 16 }), 'closed', 'Delivered');
assert.strictEqual(svc.tipBlockReason({ bookingStatusId: 17 }), 'closed', 'Completed');
assert.strictEqual(svc.tipBlockReason({ bookingStatusId: 19 }), 'closed', 'Cancelled');
assert.strictEqual(svc.tipBlockReason({ bookingStatusId: 21 }), 'closed', 'Refunded');
assert.strictEqual(svc.tipBlockReason({ bookingStatusId: 11, invoiceStatus: 'finalized' }), 'invoiced');
assert.strictEqual(svc.tipBlockReason({ bookingStatusId: 11, paymentStatus: 'Paid' }), 'paid');

assert.strictEqual(svc.cardAlreadyCharged({ paymentType: 'card' }), false, 'auto-created order before pickup');
assert.strictEqual(svc.cardAlreadyCharged({ paymentType: 'card', paymentIntentId: 'pi_hold' }), true, 'auth hold');
assert.strictEqual(svc.cardAlreadyCharged({ paymentType: 'card', paymentConfirmed: true }), true, 'captured at pickup');
assert.strictEqual(svc.cardAlreadyCharged({ paymentType: 'cash', paymentConfirmed: true }), false, 'cash never');

// Not charged: the prepaid basket moves with the tip.
assert.deepStrictEqual(
    svc.billingAfterTipChange({ total: 32, subTotal: 32, prepaidTipAmount: 2, oldTip: 2, amount: 5, cash: false, charged: false }),
    { total: 35, subTotal: 35, prepaidTipAmount: 5 }
);
// Cash: prepaid tip stays 0, the tip goes into the cash due.
assert.deepStrictEqual(
    svc.billingAfterTipChange({ total: 30, subTotal: 30, prepaidTipAmount: 0, oldTip: 0, amount: 3, cash: true, charged: false }),
    { total: 33, subTotal: 33, prepaidTipAmount: 0 }
);
// Charged: nothing prepaid changes (that is what the card holds / paid).
assert.deepStrictEqual(
    svc.billingAfterTipChange({ total: 32, subTotal: 30, prepaidTipAmount: 2, oldTip: 2, amount: 5, cash: false, charged: true }),
    { total: 32, subTotal: 30, prepaidTipAmount: 2 }
);
assert.strictEqual(
    svc.billingAfterTipChange({ total: 32, subTotal: 30, prepaidTipAmount: null, oldTip: 2, amount: 5, cash: false, charged: true }).prepaidTipAmount,
    2, 'legacy null prepaid → the old tip is what was charged'
);

// The invoice then collects the raise: tip 5, prepaid 2 → 3 more due.
const inv = buildPaymentSummary({
    laundrySubtotal: 40, serviceFee: 2, minimumOrderPayment: 28, driverTip: 5, prepaidDriverTip: 2,
    currency: 'GBP', currencySymbol: '£',
});
assert.strictEqual(inv.paidAtBooking.totalPaid, 32);
assert.strictEqual(inv.amountDueNow, 40 + 2 + 5 - 32, 'invoice charges laundry beyond minimum + the tip raise');

// ── setRecurringPlanTip against stand-in rows ─────────────────────────────
function makeRow(fields, store) {
    const row = { ...fields };
    row.update = async (patch) => { Object.assign(row, patch); store && store.updates.push([row.id, patch]); return row; };
    row.destroy = async () => { row.destroyed = true; };
    return row;
}

function setup({ orders, billings, tips, current }) {
    const store = { updates: [] };
    const plan = makeRow({ id: 6, customerId: 3, sourceBookingId: orders[0].id, status: 'active', tipAmount: null }, store);
    plan.reload = async () => plan;
    plan.toJSON = () => ({ ...plan });
    const bookingRows = orders.map((o) => makeRow(o, store));
    const billingRows = Object.fromEntries(Object.entries(billings).map(([id, b]) => [id, makeRow({ bookingId: Number(id), ...b }, store)]));
    const tipRows = tips.map((t) => makeRow(t, store));

    models.sequelize = {
        transaction: async () => ({ commit: async () => {}, rollback: async () => {}, LOCK: { UPDATE: 'UPDATE' } }),
    };
    models.recurringPlan.findByPk = async () => plan;
    models.booking.findAll = async ({ where }) => {
        // Mirror the query: series orders (plan id or source) not in the tip-closed statuses.
        const closed = svc.TIP_CLOSED_STATUSES;
        return bookingRows.filter((b) => !closed.includes(Number(b.bookingStatusId)) && !b.excludeFromSeries)
            .filter(() => Boolean(where));
    };
    models.booking.findByPk = async (id) => bookingRows.find((b) => Number(b.id) === Number(id)) || null;
    models.billingDetails.findOne = async ({ where }) => billingRows[where.bookingId] || null;
    models.tip.findAll = async ({ where }) => tipRows.filter((t) => t.bookingId === where.bookingId && !t.destroyed);
    models.tip.create = async (t) => { const r = makeRow(t, store); tipRows.push(r); return r; };
    return { plan, bookingRows, billingRows, tipRows, store, current };
}

const bookingTipOf = (env, id) =>
    env.tipRows.filter((t) => t.bookingId === id && !t.destroyed && t.source !== 'post_complete')
        .reduce((s, t) => s + Number(t.amount), 0);

(async () => {
    // 1) First order of a series (not auto-created), open, card with an auth hold:
    //    raise → this order gets 5, prepaid stays 2 (what the hold covers).
    {
        const env = setup({
            orders: [{ id: 500, orderTrackId: '500-A', bookingStatusId: 3, isRecurringAutoCreated: false, paymentType: 'card',
                paymentIntentId: 'pi_hold', invoiceStatus: 'none', subTotal: 32 }],
            billings: { 500: { total: 32, prepaidTipAmount: 2, paymentStatus: 'Pending' } },
            tips: [{ id: 1, bookingId: 500, amount: 2, source: 'booking' }],
        });
        const r = await svc.setRecurringPlanTip({ planId: 6, bookingId: 500, customerId: 3, amount: 5, actor: 'customer' });
        assert.deepStrictEqual(r.updatedBookingIds, [500], 'first order of the series is updated');
        assert.strictEqual(bookingTipOf(env, 500), 5);
        assert.strictEqual(env.billingRows[500].prepaidTipAmount, 2, 'prepaid = what the hold covers');
        assert.strictEqual(env.billingRows[500].total, 32, 'billing total = what was held');
        assert.strictEqual(env.plan.tipAmount, 5);
        assert.match(r.message, /on this order and every next order/);
        assert.strictEqual(r.results[0].status, 'updated');
    }

    // 2) Same order, lowering after the hold: this order keeps 2, plan saves 1.
    {
        const env = setup({
            orders: [{ id: 500, orderTrackId: '500-A', bookingStatusId: 3, paymentType: 'card',
                paymentIntentId: 'pi_hold', invoiceStatus: 'none', subTotal: 32 }],
            billings: { 500: { total: 32, prepaidTipAmount: 2, paymentStatus: 'Pending' } },
            tips: [{ id: 1, bookingId: 500, amount: 2, source: 'booking' }],
        });
        const r = await svc.setRecurringPlanTip({ planId: 6, bookingId: 500, amount: 1, actor: 'admin' });
        assert.deepStrictEqual(r.updatedBookingIds, []);
        assert.deepStrictEqual(r.unchangedBookings, [{ id: 500, orderTrackId: '500-A', reason: 'lowering_after_charge' }]);
        assert.strictEqual(bookingTipOf(env, 500), 2, 'this order keeps its tip');
        assert.strictEqual(env.plan.tipAmount, 1, 'the lower tip is saved for the next orders');
        assert.match(r.message, /already charged .* keeps it\. The new tip of 1\.00 applies from the next order/);
    }

    // 3) Auto-created card order before pickup (no hold): lowering is fine and
    //    the prepaid basket follows (the pickup charge takes the current tip).
    {
        const env = setup({
            orders: [
                { id: 445, orderTrackId: '445-S', bookingStatusId: 17, paymentType: 'card', invoiceStatus: 'none', subTotal: 30 },
                { id: 447, orderTrackId: '447-N', bookingStatusId: 1, isRecurringAutoCreated: true, paymentType: 'card',
                    invoiceStatus: 'none', subTotal: 32 },
            ],
            billings: { 445: { total: 32, prepaidTipAmount: 2, paymentStatus: 'Paid' }, 447: { total: 32, prepaidTipAmount: 2, paymentStatus: 'Pending' } },
            tips: [{ id: 1, bookingId: 445, amount: 2, source: 'booking' }, { id: 2, bookingId: 447, amount: 2, source: 'booking' }],
        });
        const r = await svc.setRecurringPlanTip({ planId: 6, bookingId: 447, amount: 0, actor: 'customer', customerId: 3 });
        assert.deepStrictEqual(r.updatedBookingIds, [447]);
        assert.strictEqual(bookingTipOf(env, 447), 0);
        assert.strictEqual(env.billingRows[447].prepaidTipAmount, 0);
        assert.strictEqual(env.billingRows[447].total, 30);
        assert.strictEqual(bookingTipOf(env, 445), 2, 'the completed order is never touched');
        assert.match(r.message, /Tip removed from this order and every next order/);
    }

    // 4) Looking at a COMPLETED order: its bill does not change; the open next
    //    order is updated; the message points to "Add extra tip".
    {
        const env = setup({
            orders: [
                { id: 446, orderTrackId: '446-C', bookingStatusId: 17, paymentType: 'card', invoiceStatus: 'finalized', subTotal: 31.5 },
                { id: 447, orderTrackId: '447-N', bookingStatusId: 1, paymentType: 'card', invoiceStatus: 'none', subTotal: 32 },
            ],
            billings: { 446: { total: 31.5, prepaidTipAmount: 1.5, paymentStatus: 'Paid' }, 447: { total: 32, prepaidTipAmount: 2, paymentStatus: 'Pending' } },
            tips: [{ id: 1, bookingId: 446, amount: 1.5, source: 'booking' }, { id: 2, bookingId: 447, amount: 2, source: 'booking' }],
        });
        const r = await svc.setRecurringPlanTip({ planId: 6, bookingId: 446, amount: 4, actor: 'admin' });
        assert.deepStrictEqual(r.updatedBookingIds, [447]);
        assert.deepStrictEqual(r.unchangedBookings, [{ id: 446, orderTrackId: '446-C', reason: 'closed' }]);
        assert.strictEqual(bookingTipOf(env, 446), 1.5);
        assert.strictEqual(bookingTipOf(env, 447), 4);
        assert.match(r.message, /Tip of 4\.00 applies from the next order\. This order is already delivered or closed, so its bill does not change\. To tip this order, use "Add extra tip"\. Also updated: #447-N\./);
    }

    // 5) Invoiced / paid open orders: skipped with the reason; message says
    //    "Add extra tip" after delivery.
    {
        const env = setup({
            orders: [
                { id: 600, orderTrackId: '600', bookingStatusId: 11, paymentType: 'card', invoiceStatus: 'finalized', subTotal: 30 },
                { id: 601, orderTrackId: '601', bookingStatusId: 11, paymentType: 'cash', invoiceStatus: 'none', subTotal: 30 },
            ],
            billings: { 600: { total: 30, prepaidTipAmount: 0, paymentStatus: 'Pending' }, 601: { total: 30, prepaidTipAmount: 0, paymentStatus: 'Paid' } },
            tips: [],
        });
        const r = await svc.setRecurringPlanTip({ planId: 6, bookingId: 600, amount: 3, actor: 'admin' });
        assert.deepStrictEqual(r.unchangedBookings, [
            { id: 600, orderTrackId: '600', reason: 'invoiced' },
            { id: 601, orderTrackId: '601', reason: 'paid' },
        ]);
        assert.strictEqual(env.plan.tipAmount, 3);
        assert.match(r.message, /This order is already invoiced, so its bill does not change\. To tip this order, use "Add extra tip" after delivery\. Order #601 is already paid, so it is not changed\./);
    }

    // 6) Cash first order: the tip goes into the cash due (prepaid stays 0).
    {
        const env = setup({
            orders: [{ id: 700, orderTrackId: '700', bookingStatusId: 4, paymentType: 'cash', paymentConfirmed: false,
                invoiceStatus: 'none', subTotal: 30 }],
            billings: { 700: { total: 30, prepaidTipAmount: 0, paymentStatus: 'Pending' } },
            tips: [],
        });
        const r = await svc.setRecurringPlanTip({ planId: 6, bookingId: 700, amount: 2.5, actor: 'admin' });
        assert.deepStrictEqual(r.updatedBookingIds, [700]);
        assert.strictEqual(bookingTipOf(env, 700), 2.5);
        assert.strictEqual(env.billingRows[700].prepaidTipAmount, 0);
        assert.strictEqual(env.billingRows[700].total, 32.5);
        assert.strictEqual(env.tipRows.find((t) => t.bookingId === 700).source, 'booking');
    }

    // 7) Plan-level change (no order looked at): neutral message.
    {
        setup({ orders: [{ id: 800, orderTrackId: '800', bookingStatusId: 17, paymentType: 'card', subTotal: 0 }], billings: {}, tips: [] });
        const r = await svc.setRecurringPlanTip({ planId: 6, amount: 2, actor: 'admin' });
        assert.deepStrictEqual(r.results, []);
        assert.strictEqual(r.message, 'Tip for this recurring service is now 2.00.');
    }

    console.log('recurringTipCurrentOrder.test.js: ok');
    process.exit(0);
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
