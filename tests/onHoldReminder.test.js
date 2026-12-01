'use strict';

/**
 * On-hold reminders (services/onHoldReminderService.js): when the automatic one
 * is due, who may remind by hand, and that each reminder is a push + WhatsApp
 * and is recorded. No database: models are faked.
 *   node tests/onHoldReminder.test.js
 */

const assert = require('assert');
require('./helpers/stubModels')();
const svc = require('../services/onHoldReminderService');

const H = 60 * 60 * 1000;
const t0 = new Date('2026-12-01T09:00:00Z');

function fakeWorld({ status = 18, items = 2, shopAuto = true, reminders = [] } = {}) {
    const sent = { push: [], whatsapp: [], records: [...reminders] };
    const held = Array.from({ length: items }, (_, i) => ({ id: i + 1, createdAt: t0, service: { name: 'Dry Clean' }, subCategory: { name: 'Shirt' } }));
    const models = {
        booking: {
            findByPk: async (id) => ({ id, customerId: 77, orderTrackId: '12-345', bookingStatusId: status, laundryShopId: 5 }),
            findAll: async () => [{ id: 12 }],
        },
        OnHoldConfirmation: { findAll: async () => held },
        onHoldReminder: {
            findAll: async () => sent.records.map((r, i) => ({ id: i + 1, ...r })),
            create: async (v) => {
                const rec = { id: sent.records.length + 1, createdAt: new Date(now.t), ...v };
                sent.records.push(rec);
                return rec;
            },
        },
        bussinessInformation: { findOne: async () => ({ id: 3, shopAddressId: 5, onHoldAutoReminder: shopAuto }) },
        service: {},
        subCategories: {},
    };
    const now = { t: t0.getTime() };
    const deps = {
        models,
        now: () => new Date(now.t),
        runtime: {
            getBoolean: async () => true,
            getInteger: async (k) => (k === 'onHoldReminderAfterHours' ? 6 : 3),
        },
        sendNotification: async (userId, title, body, data) => sent.push.push({ userId, title, body, data }),
        notifyWhatsApp: (event, bookingId, opts) => sent.whatsapp.push({ event, bookingId, opts }),
    };
    return { deps, sent, now };
}

(async () => {
    // Due times
    assert.deepStrictEqual(
        svc.nextAutoReminderAt({ heldAt: t0, sentAt: [], afterHours: 6, maxCount: 3 }),
        new Date(t0.getTime() + 6 * H), 'first one 6h after the hold');
    assert.deepStrictEqual(
        svc.nextAutoReminderAt({ heldAt: t0, sentAt: [new Date(t0.getTime() + 6 * H)], afterHours: 6, maxCount: 3 }),
        new Date(t0.getTime() + 12 * H), 'then 6h after the last one');
    assert.strictEqual(
        svc.nextAutoReminderAt({ heldAt: t0, sentAt: [t0, t0, t0], afterHours: 6, maxCount: 3 }),
        null, 'stops after the most');
    assert.deepStrictEqual(
        svc.nextAutoReminderAt({ heldAt: t0, sentAt: [new Date(t0.getTime() - H)], afterHours: 6, maxCount: 1 }),
        new Date(t0.getTime() + 6 * H), 'reminders before this round of holds do not count');

    // Automatic on for the shop: no manual button; the job sends when due
    let w = fakeWorld({ shopAuto: true });
    let st = await svc.reminderState(12, w.deps);
    assert.strictEqual(st.automatic, true);
    assert.strictEqual(st.canRemind, false, 'no button while automatic is on');
    await assert.rejects(() => svc.sendManualReminder(12, { sentBy: 'shop' }, w.deps), /Automatic reminders are on/);
    assert.strictEqual(await svc.runDueReminders(w.deps), 0, 'not due yet');
    w.now.t += 6 * H;
    assert.strictEqual(await svc.runDueReminders(w.deps), 1, 'due after 6h');
    assert.strictEqual(w.sent.push[0].userId, 77);
    assert.strictEqual(w.sent.push[0].data.type, 'ORDER_ON_HOLD', 'opens the answer sheet');
    assert.match(w.sent.push[0].title, /Reminder/);
    assert.strictEqual(w.sent.whatsapp[0].event, 'on_hold');
    assert.match(w.sent.whatsapp[0].opts.dedupeKey, /^remind-\d+$/, 'a new WhatsApp per reminder');
    assert.strictEqual(w.sent.records[0].sentBy, 'system');
    assert.strictEqual(await svc.runDueReminders(w.deps), 0, 'not twice');

    // Automatic off for the shop: the shop and admins remind by hand, not twice within the gap
    w = fakeWorld({ shopAuto: false });
    st = await svc.reminderState(12, w.deps);
    assert.deepStrictEqual([st.automatic, st.canRemind], [false, true]);
    assert.strictEqual(await svc.runDueReminders(w.deps), 0, 'job leaves this shop alone');
    st = await svc.sendManualReminder(12, { sentBy: 'shop', actorUserId: 9 }, w.deps);
    assert.strictEqual(w.sent.records[0].sentBy, 'shop');
    assert.strictEqual(w.sent.push.length, 1);
    assert.strictEqual(w.sent.whatsapp.length, 1);
    assert.strictEqual(st.canRemind, false);
    assert.ok(st.canRemindFrom, 'says when it can be sent again');
    await assert.rejects(() => svc.sendManualReminder(12, { sentBy: 'admin' }, w.deps), /less than 30 minutes/);
    w.now.t += 31 * 60 * 1000;
    await svc.sendManualReminder(12, { sentBy: 'admin' }, w.deps);
    assert.strictEqual(w.sent.records[1].sentBy, 'admin');

    // Nothing to answer: no reminder
    w = fakeWorld({ status: 22, shopAuto: false });
    st = await svc.reminderState(12, w.deps);
    assert.strictEqual(st.waitingForCustomer, false);
    await assert.rejects(() => svc.sendManualReminder(12, { sentBy: 'shop' }, w.deps), /nothing left to answer/);

    console.log('onHoldReminder.test.js: ok');
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
