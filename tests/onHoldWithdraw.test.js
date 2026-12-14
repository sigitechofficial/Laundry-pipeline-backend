'use strict';

/**
 * The shop removes an on-hold item it added by mistake
 * (services/Agent/onHoldWithdrawService.js), with in-memory models.
 */

const assert = require('assert/strict');
const {
    createOnHoldWithdrawService,
    nextStatus,
    customerMessage,
} = require('../services/Agent/onHoldWithdrawService');

class Rejected extends Error {}

function setup({ status = 18, holds = [], history = [], pushFails = false } = {}) {
    const db = {
        booking: { id: 500, bookingStatusId: status, customerId: 7, driverId: 3, orderTrackId: '2300-111' },
        holds: holds.map((h) => ({ bookingId: 500, deleted: false, resolvedAt: null, responseConformation: false, ...h })),
        history: history.map((s, i) => ({ id: i + 1, bookingId: 500, bookingStatusId: s })),
    };
    const pushes = [];
    const holdRow = (h) => ({
        ...h,
        subCategory: { name: 'Silk Dress' },
        async destroy() { db.holds = db.holds.filter((x) => x.id !== h.id); },
    });
    const models = {
        sequelize: { transaction: async (fn) => fn({ LOCK: { UPDATE: 'UPDATE' } }) },
        service: {},
        subCategories: {},
        booking: {
            async findByPk(id) { return Number(id) === db.booking.id ? db.booking : null; },
            async update(vals) { Object.assign(db.booking, vals); },
        },
        OnHoldConfirmation: {
            async findOne({ where }) {
                const h = db.holds.find((x) => x.id === where.id && x.bookingId === where.bookingId);
                return h ? holdRow(h) : null;
            },
            async findAll({ where }) {
                return db.holds.filter((x) => x.bookingId === where.bookingId && !x.deleted && x.resolvedAt == null);
            },
        },
        bookingHistory: {
            async findOne({ where }) {
                const rows = db.history.filter((r) => where.bookingStatusId.includes(r.bookingStatusId));
                return rows.length ? rows[rows.length - 1] : null;
            },
            async create(row) { db.history.push({ id: db.history.length + 1, ...row }); },
        },
    };
    const svc = createOnHoldWithdrawService({
        models,
        sendNotification: async (...args) => {
            if (pushFails) throw new Error('fcm down');
            pushes.push(args);
        },
        bookingWallClockNow: async () => ({ date: '2026-12-09', time: '10:00' }),
        log: () => {},
        validationError: (m) => new Rejected(m),
        notFoundError: (m) => new Rejected(m),
    });
    return { db, svc, pushes };
}

async function run() {
    // nextStatus
    assert.equal(nextStatus([], 11), 11);
    assert.equal(nextStatus([], 10), 10);
    assert.equal(nextStatus([], null), 11);
    assert.equal(nextStatus([{ responseConformation: false }], 11), 18);
    assert.equal(nextStatus([{ responseConformation: true }], 11), 22);

    // Message wording.
    const m1 = customerMessage({ name: 'Silk Dress', orderNo: '2300-111', waitingLeft: 0 });
    assert.equal(m1.title, 'Order #2300-111: Silk Dress is no longer on hold');
    assert.match(m1.body, /nothing for you to do/);
    assert.match(customerMessage({ name: 'X', orderNo: 1, waitingLeft: 2 }).body, /2 items to answer/);

    // Only hold on the order → back to the status before the hold, customer told.
    {
        const { db, svc, pushes } = setup({ holds: [{ id: 1 }], history: [9, 10, 11, 18] });
        const out = await svc.withdraw({ bookingId: 500, onHoldId: 1, actorUserId: 42 });
        assert.deepEqual(out, { bookingStatusId: 11, remaining: 0, waiting: 0 });
        assert.equal(db.holds.length, 0);
        assert.equal(db.booking.bookingStatusId, 11);
        assert.equal(db.history[db.history.length - 1].bookingStatusId, 11);
        assert.equal(pushes.length, 1);
        assert.equal(pushes[0][0], 7);
        assert.equal(pushes[0][1], 'Order #2300-111: Silk Dress is no longer on hold');
        assert.equal(pushes[0][3].type, undefined);
    }

    // Another item still waiting → stays on hold, push opens the on-hold sheet.
    {
        const { db, svc, pushes } = setup({ holds: [{ id: 1 }, { id: 2 }], history: [11, 18] });
        const out = await svc.withdraw({ bookingId: 500, onHoldId: 1 });
        assert.deepEqual(out, { bookingStatusId: 18, remaining: 1, waiting: 1 });
        assert.equal(db.booking.bookingStatusId, 18);
        assert.equal(db.history.length, 2, 'no history row when the status stays');
        assert.equal(pushes[0][3].type, 'ORDER_ON_HOLD');
        assert.match(pushes[0][2], /1 item to answer/);
    }

    // The other item is already answered → Issue resolving (22), like a last answer.
    {
        const { db, svc } = setup({ holds: [{ id: 1 }, { id: 2, responseConformation: true }], history: [11, 18] });
        const out = await svc.withdraw({ bookingId: 500, onHoldId: 1 });
        assert.equal(out.bookingStatusId, 22);
        assert.equal(db.booking.bookingStatusId, 22);
        assert.equal(db.history[db.history.length - 1].bookingStatusId, 22);
    }

    // Holds from an earlier, finished round don't count.
    {
        const { db, svc } = setup({
            holds: [{ id: 1, resolvedAt: new Date(), responseConformation: true }, { id: 2 }],
            history: [11, 18, 22, 11, 18],
        });
        const out = await svc.withdraw({ bookingId: 500, onHoldId: 2 });
        assert.equal(out.bookingStatusId, 11);
        assert.equal(db.holds.length, 1);
    }

    // Refusals: answered item, order not on hold, finished hold, wrong order, unknown id.
    const refuses = async (opts, input, re) => {
        const { db, svc, pushes } = setup(opts);
        const before = db.holds.length;
        await assert.rejects(svc.withdraw(input), (e) => e instanceof Rejected && re.test(e.message));
        assert.equal(db.holds.length, before);
        assert.equal(pushes.length, 0);
    };
    await refuses({ holds: [{ id: 1, responseConformation: true }] }, { bookingId: 500, onHoldId: 1 }, /already answered/);
    await refuses({ status: 22, holds: [{ id: 1 }] }, { bookingId: 500, onHoldId: 1 }, /not waiting for the customer/);
    await refuses({ status: 11, holds: [{ id: 1 }] }, { bookingId: 500, onHoldId: 1 }, /not waiting for the customer/);
    await refuses({ holds: [{ id: 1, deleted: true }] }, { bookingId: 500, onHoldId: 1 }, /already finished/);
    await refuses({ holds: [{ id: 1, resolvedAt: new Date() }] }, { bookingId: 500, onHoldId: 1 }, /already finished/);
    await refuses({ holds: [{ id: 1, bookingId: 999 }] }, { bookingId: 500, onHoldId: 1 }, /not found/);
    await refuses({ holds: [{ id: 1 }] }, { bookingId: 500, onHoldId: 0 }, /required/);
    await refuses({ holds: [{ id: 1 }] }, { bookingId: 501, onHoldId: 1 }, /Order not found/);

    // Office (admin): may take off an answered hold while the shop hasn't dealt with it.
    {
        const { db, svc, pushes } = setup({
            status: 22,
            holds: [{ id: 1, responseConformation: true }, { id: 2, responseConformation: true }],
            history: [11, 18, 22],
        });
        const out = await svc.withdraw({ bookingId: 500, onHoldId: 1, byAdmin: true });
        assert.deepEqual(out, { bookingStatusId: 22, remaining: 1, waiting: 0 });
        assert.equal(db.history.length, 3, 'still Issue resolving: no new history row');
        assert.match(pushes[0][2], /^We took Silk Dress off hold/);
    }
    {
        const { db, svc } = setup({ status: 22, holds: [{ id: 1, responseConformation: true }], history: [10, 18, 22] });
        const out = await svc.withdraw({ bookingId: 500, onHoldId: 1, byAdmin: true });
        assert.equal(out.bookingStatusId, 10);
        assert.equal(db.booking.bookingStatusId, 10);
    }
    await refuses({ status: 11, holds: [{ id: 1 }] }, { bookingId: 500, onHoldId: 1, byAdmin: true }, /not on hold any more/);
    await refuses({ status: 22, holds: [{ id: 1, deleted: true, responseConformation: true }] }, { bookingId: 500, onHoldId: 1, byAdmin: true }, /already finished/);

    // A failing push never undoes the removal.
    {
        const { db, svc } = setup({ holds: [{ id: 1 }], history: [11, 18], pushFails: true });
        const out = await svc.withdraw({ bookingId: 500, onHoldId: 1 });
        assert.equal(out.bookingStatusId, 11);
        assert.equal(db.holds.length, 0);
    }

    console.log('onHoldWithdraw tests passed');
}

run().catch((err) => {
    console.error(err);
    process.exit(1);
});
