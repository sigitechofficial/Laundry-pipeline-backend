'use strict';

/**
 * On-hold reminders: a shop put items on hold and the customer has not answered.
 *
 * Automatic (admin: Policies → Runtime checks): when on, and on for the order's
 * shop (bussinessInformations.onHoldAutoReminder), the customer is reminded every
 * `onHoldReminderAfterHours` hours after the items were held, at most
 * `onHoldReminderMaxCount` times per round of held items.
 *
 * By hand: when automatic reminders are off for the shop, the shop (app) and
 * admins (order page) get a "Remind customer" button.
 *
 * Every reminder is a push (opens the on-hold answer sheet) and a WhatsApp
 * message (the approved on-hold template), and is recorded in onHoldReminders.
 */

const { ValidationError, NotFoundError, ConflictError } = require('../middlewares/universalErrorHandler');
const { ON_HOLD_STATUS_ID } = require('../utils/onHoldCustomerState');

/** Least time between two reminders to one customer for one order, by hand or not. */
const MIN_GAP_MINUTES = 30;
const JOB_INTERVAL_MS = 10 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

function models() {
    return require('../models');
}

/**
 * When the next automatic reminder is due, or null when none is (pure).
 * @param {object} p
 * @param {Date} p.heldAt latest time an unanswered item was put on hold
 * @param {Date[]} p.sentAt reminders sent since then (any sender)
 * @param {number} p.afterHours
 * @param {number} p.maxCount
 */
function nextAutoReminderAt({ heldAt, sentAt = [], afterHours, maxCount }) {
    if (!heldAt) return null;
    const since = sentAt.filter((d) => d && new Date(d) >= new Date(heldAt));
    if (since.length >= maxCount) return null;
    const last = since.length
        ? new Date(Math.max(...since.map((d) => new Date(d).getTime())))
        : new Date(heldAt);
    return new Date(last.getTime() + Number(afterHours) * HOUR_MS);
}

/** When a reminder can next be sent by hand (pure). */
function nextManualAt(lastSentAt) {
    if (!lastSentAt) return null;
    return new Date(new Date(lastSentAt).getTime() + MIN_GAP_MINUTES * 60 * 1000);
}

async function settings(deps = {}) {
    const runtime = deps.runtime || require('./Admin/runtimeSettingsService');
    const [enabled, afterHours, maxCount] = await Promise.all([
        runtime.getBoolean('onHoldAutoReminderEnabled'),
        runtime.getInteger('onHoldReminderAfterHours'),
        runtime.getInteger('onHoldReminderMaxCount'),
    ]);
    return {
        enabled: Boolean(enabled),
        afterHours: Number(afterHours) || 6,
        maxCount: Number(maxCount) || 3,
    };
}

/** The business row of the order's shop (bussinessInformations.shopAddressId = booking.laundryShopId). */
async function shopBusinessFor(bookingRow, db) {
    if (!bookingRow?.laundryShopId) return null;
    return db.bussinessInformation.findOne({
        where: { shopAddressId: bookingRow.laundryShopId },
        attributes: ['id', 'shopAddressId', 'shopName', 'onHoldAutoReminder'],
    });
}

/** Unanswered held items of a booking (not answered, not taken off by the shop). */
async function openItems(bookingId, db) {
    return db.OnHoldConfirmation.findAll({
        where: { bookingId, responseConformation: false, deleted: false },
        include: [
            { model: db.service, attributes: ['id', 'name'], paranoid: false, required: false },
            { model: db.subCategories, attributes: ['id', 'name'], paranoid: false, required: false },
        ],
        order: [['id', 'ASC']],
    });
}

/**
 * Where an order stands for reminders: is the customer's answer awaited, are
 * automatic reminders on for its shop, what was sent, and can someone remind now.
 */
async function reminderState(bookingId, deps = {}) {
    const db = deps.models || models();
    const now = deps.now ? deps.now() : new Date();
    const row = await db.booking.findByPk(bookingId, {
        attributes: ['id', 'customerId', 'orderTrackId', 'bookingStatusId', 'laundryShopId'],
    });
    if (!row) throw new NotFoundError('Booking not found');

    const items = Number(row.bookingStatusId) === ON_HOLD_STATUS_ID ? await openItems(row.id, db) : [];
    const waiting = items.length > 0;
    const heldAt = waiting
        ? new Date(Math.max(...items.map((i) => new Date(i.createdAt).getTime())))
        : null;
    const reminders = await db.onHoldReminder.findAll({
        where: { bookingId: row.id },
        order: [['createdAt', 'ASC']],
        attributes: ['id', 'sentBy', 'createdAt'],
    });
    const sinceHold = heldAt ? reminders.filter((r) => new Date(r.createdAt) >= heldAt) : [];
    const last = reminders.length ? reminders[reminders.length - 1] : null;

    const cfg = await settings(deps);
    const business = await shopBusinessFor(row, db);
    const shopAuto = business ? business.onHoldAutoReminder !== false : true;
    const automatic = cfg.enabled && shopAuto;

    const nextAuto = automatic && waiting
        ? nextAutoReminderAt({ heldAt, sentAt: sinceHold.map((r) => r.createdAt), afterHours: cfg.afterHours, maxCount: cfg.maxCount })
        : null;
    const manualFrom = nextManualAt(last?.createdAt);
    const manualAllowed = waiting && !automatic;

    return {
        bookingId: row.id,
        orderTrackId: row.orderTrackId,
        waitingForCustomer: waiting,
        waitingItems: items.length,
        heldAt,
        automatic,
        automaticGlobal: cfg.enabled,
        automaticForShop: shopAuto,
        afterHours: cfg.afterHours,
        maxCount: cfg.maxCount,
        nextAutomaticAt: nextAuto,
        remindersThisRound: sinceHold.length,
        lastReminder: last ? { sentBy: last.sentBy, at: last.createdAt } : null,
        canRemind: manualAllowed && (!manualFrom || manualFrom <= now),
        canRemindFrom: manualAllowed && manualFrom && manualFrom > now ? manualFrom : null,
        history: reminders.map((r) => ({ sentBy: r.sentBy, at: r.createdAt })),
    };
}

function pushText(items, orderTrackId) {
    const { onHoldPushBody } = require('../utils/onHoldSummary');
    return {
        title: 'Reminder: your answer is needed',
        body: `Still waiting for your answer: ${onHoldPushBody(items, orderTrackId)}`,
    };
}

/** Push + WhatsApp to the customer, and the record. */
async function deliver(row, items, sentBy, actorUserId, deps = {}) {
    const db = deps.models || models();
    const rec = await db.onHoldReminder.create({
        bookingId: row.id,
        sentBy,
        actorUserId: actorUserId || null,
        itemCount: items.length,
    });
    const { title, body } = pushText(items, row.orderTrackId);
    const send = deps.sendNotification || require('../utils/notification').sendNotification;
    const whatsapp = deps.notifyWhatsApp || require('./whatsappService').notifyWhatsApp;
    try {
        await send(row.customerId, title, body, {
            bookingId: String(row.id),
            type: 'ORDER_ON_HOLD',
            reminder: '1',
        });
    } catch (err) {
        console.warn(`[onHoldReminder] push failed booking=${row.id}:`, err?.message || err);
    }
    // Same approved template as the first on-hold message; one per reminder.
    whatsapp('on_hold', row.id, { dedupeKey: `remind-${rec.id}`, extra: { itemCount: items.length } });
    return rec;
}

/**
 * Remind by hand ('shop' | 'admin'). Only while the customer's answer is awaited,
 * only when automatic reminders are off for the shop, and not twice within
 * MIN_GAP_MINUTES.
 */
async function sendManualReminder(bookingId, { sentBy, actorUserId = null } = {}, deps = {}) {
    if (!['shop', 'admin'].includes(sentBy)) throw new ValidationError('sentBy must be shop or admin');
    const db = deps.models || models();
    const state = await reminderState(bookingId, deps);
    if (!state.waitingForCustomer) {
        throw new ValidationError('The customer has nothing left to answer on this order');
    }
    if (state.automatic) {
        throw new ConflictError(
            `Automatic reminders are on for this shop (every ${state.afterHours} hours), so there is no manual reminder`
        );
    }
    if (!state.canRemind) {
        throw new ConflictError(`A reminder was sent less than ${MIN_GAP_MINUTES} minutes ago`);
    }
    const row = await db.booking.findByPk(bookingId, {
        attributes: ['id', 'customerId', 'orderTrackId', 'bookingStatusId', 'laundryShopId'],
    });
    const items = await openItems(row.id, db);
    await deliver(row, items, sentBy, actorUserId, deps);
    return reminderState(bookingId, deps);
}

/** Scheduler tick: send every automatic reminder that is due. Returns how many. */
async function runDueReminders(deps = {}) {
    const db = deps.models || models();
    const now = deps.now ? deps.now() : new Date();
    const cfg = await settings(deps);
    if (!cfg.enabled) return 0;

    const waiting = await db.booking.findAll({
        where: { bookingStatusId: ON_HOLD_STATUS_ID },
        attributes: ['id'],
        limit: 500,
    });
    let sent = 0;
    for (const b of waiting) {
        try {
            const state = await reminderState(b.id, deps);
            if (!state.automatic || !state.nextAutomaticAt || state.nextAutomaticAt > now) continue;
            const last = state.lastReminder?.at;
            if (last && nextManualAt(last) > now) continue; // never two inside the gap
            const row = await db.booking.findByPk(b.id, {
                attributes: ['id', 'customerId', 'orderTrackId', 'bookingStatusId', 'laundryShopId'],
            });
            const items = await openItems(b.id, db);
            if (!items.length) continue;
            await deliver(row, items, 'system', null, deps);
            sent += 1;
        } catch (err) {
            console.warn(`[onHoldReminder] booking=${b.id}:`, err?.message || err);
        }
    }
    if (sent) console.log(`[onHoldReminder] sent ${sent} automatic reminder(s)`);
    return sent;
}

let timer = null;
function startOnHoldReminderJob() {
    if (timer) return;
    const tick = async () => {
        try {
            await runDueReminders();
        } catch (err) {
            console.error('[onHoldReminder] job error:', err?.message || err);
        } finally {
            timer = setTimeout(tick, JOB_INTERVAL_MS);
        }
    };
    timer = setTimeout(tick, 60 * 1000);
    console.log(`[onHoldReminder] job scheduled every ${JOB_INTERVAL_MS / 60000} min`);
}

/** Admin: switch automatic reminders on or off for one shop (its business information id). */
async function setShopAutoReminder(businessId, enabled, deps = {}) {
    const db = deps.models || models();
    const biz = await db.bussinessInformation.findByPk(Number(businessId));
    if (!biz) throw new NotFoundError('Shop not found');
    await biz.update({ onHoldAutoReminder: Boolean(enabled) });
    return getShopAutoReminder(businessId, deps);
}

async function getShopAutoReminder(businessId, deps = {}) {
    const db = deps.models || models();
    const biz = await db.bussinessInformation.findByPk(Number(businessId), {
        attributes: ['id', 'shopName', 'onHoldAutoReminder'],
    });
    if (!biz) throw new NotFoundError('Shop not found');
    const cfg = await settings(deps);
    return {
        businessId: biz.id,
        shopName: biz.shopName,
        onHoldAutoReminder: biz.onHoldAutoReminder !== false,
        automaticGlobal: cfg.enabled,
        afterHours: cfg.afterHours,
        maxCount: cfg.maxCount,
    };
}

module.exports = {
    MIN_GAP_MINUTES,
    nextAutoReminderAt,
    nextManualAt,
    reminderState,
    sendManualReminder,
    runDueReminders,
    startOnHoldReminderJob,
    setShopAutoReminder,
    getShopAutoReminder,
};
