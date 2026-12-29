'use strict';

/**
 * A ticket from report to "it's sorted" against the local database: who is waiting, the
 * queues, the rating, the overview. Run: npm run test:support-progress. Makes its own people and
 * tickets and removes them. Pushes and emails are recorded, not sent.
 */
const assert = require('assert');
const stub = (path, exports) => { require.cache[require.resolve(path)] = { id: 'stub', filename: 'stub', loaded: true, exports }; };
const alerts = [];
stub('../utils/notification', { sendNotification: async () => {} });
stub('../services/Admin/adminAlertService', { sendAdminAlert: async (a) => { alerts.push(a); } });
stub('../services/email/emailOutbox', { enqueueEmail: async () => {} });

const { Op } = require('sequelize');
const models = require('../models');
const service = require('../services/support/supportTicketService');
const catalog = require('../services/support/supportCatalog');

const LONG = 'A long enough description of what happened here.';
const authz = { isPlatformAdmin: true };

async function main() {
  const [order] = await models.sequelize.query(
    `SELECT b.id, b.customerId, a.userId AS ownerId FROM bookings b JOIN addressDbs a ON a.id = b.laundryShopId
      JOIN users u ON u.id = b.customerId WHERE a.userId IS NOT NULL AND b.deletedAt IS NULL ORDER BY b.id DESC LIMIT 1`,
    { type: models.sequelize.QueryTypes.SELECT }
  );
  assert.ok(order, 'needs one order with a shop');
  const tag = Date.now();
  const customer = await models.users.create({ firstName: 'Progress', lastName: 'Test', email: `progress-${tag}@example.test`, userTypeId: 2, status: true });
  const adminUser = await models.users.create({ firstName: 'Ada', lastName: 'Support', email: `ada-${tag}@example.test`, userTypeId: 1, status: true });
  const admin = { id: adminUser.id, name: 'Ada Support' };
  const viewer = { id: order.ownerId, role: 'owner', shopUserId: order.ownerId, firstName: 'Shop', lastName: 'Owner' };
  const made = [];
  const row = (id) => models.supportTicket.findByPk(id);
  const inQueue = async (queue, id) => (await service.adminList({ authz, adminId: admin.id, queue, limit: 100, q: undefined })).tickets.some((t) => t.id === id);
  const open = async () => {
    const r = await service.createCustomerTicket({ customerId: customer.id, categoryCode: 'app_bug', description: `${LONG} ${made.length}` });
    made.push(r.ticket.id);
    return r.ticket;
  };
  try {
    // New: waiting for support, in "Needs a reply", not late
    const t = await open();
    assert.strictEqual(t.progress.title, "We've got your report");
    assert.strictEqual(t.feedback.canConfirm, true);
    assert.strictEqual(t.feedback.canRate, false);
    assert.ok(await inQueue('needs_reply', t.id));
    assert.ok(!(await inQueue('overdue', t.id)));
    let a = await service.adminGet(authz, admin, t.id);
    assert.strictEqual(a.nextStep.key, 'first_reply');
    assert.strictEqual(a.theySee.title, "We've got your report");
    await assert.rejects(service.adminNoReplyNeeded(authz, admin, t.id), /first reply/);

    // Past its promise: late, for that priority only
    const cfg = await service.settings();
    await models.supportTicket.update({ awaitingReplySince: new Date(Date.now() - (cfg.promiseHours.low + 1) * 3600000) }, { where: { id: t.id } });
    assert.ok(await inQueue('overdue', t.id));
    a = await service.adminGet(authz, admin, t.id);
    assert.strictEqual(a.replyClock.state, 'overdue');

    // An internal note is not an answer; a reply is
    await service.adminMessage(authz, admin, t.id, { channel: 'internal', body: 'checking' });
    assert.ok((await row(t.id)).awaitingReplySince);
    a = await service.adminMessage(authz, admin, t.id, { channel: 'customer', body: 'We are looking' });
    assert.strictEqual(a.nextStep.key, 'finish');
    assert.ok(!(await inQueue('needs_reply', t.id)));
    const list = await service.adminList({ authz, adminId: admin.id, queue: 'all', q: 'Progress Test' });
    assert.deepStrictEqual(list.tickets.find((x) => x.id === t.id).lastMessage, { from: 'admin', text: 'We are looking' });
    assert.ok(Number.isInteger(list.counts.needs_reply) && Number.isInteger(list.counts.overdue));

    // The customer writes twice: the wait runs from the first; "thanks" can be skipped
    await service.customerReply(customer.id, t.id, { body: 'Any news?' });
    const since = (await row(t.id)).awaitingReplySince.getTime();
    await service.customerReply(customer.id, t.id, { body: 'Hello?' });
    assert.strictEqual((await row(t.id)).awaitingReplySince.getTime(), since);
    a = await service.adminNoReplyNeeded(authz, admin, t.id);
    assert.strictEqual(a.replyClock.state, 'none');

    // Solved by support → the customer says yes, with a rating; twice changes nothing
    await service.adminSetStatus(authz, admin, t.id, { status: 'resolved', note: 'Fixed in the new app.' });
    let c = await service.getCustomerTicket(customer.id, t.id);
    assert.strictEqual(c.progress.title, 'Is it sorted now?');
    assert.deepStrictEqual([c.feedback.canConfirm, c.feedback.canReopen, c.feedback.canRate], [true, true, true]);
    await assert.rejects(service.customerConfirm(customer.id, t.id, { rating: 6 }), /1 to 5/);
    await service.customerConfirm(customer.id, t.id, {});
    c = await service.customerConfirm(customer.id, t.id, { rating: 2, comment: 'Too slow' });
    assert.deepStrictEqual([c.progress.title, c.feedback.rating, c.feedback.canRate], ['Solved', 2, false]);
    assert.ok(alerts.some((x) => x.title.startsWith('2-star rating')));
    const events = async () => (await models.supportTicketEvent.findAll({ where: { ticketId: t.id } })).map((e) => e.action);
    const before = (await events()).filter((e) => e === 'confirmed').length;
    await service.customerConfirm(customer.id, t.id, {});
    assert.strictEqual((await events()).filter((e) => e === 'confirmed').length, before);
    assert.strictEqual(before, 1);

    // A reply reopens it: not sorted after all
    c = await service.customerReply(customer.id, t.id, { body: 'It broke again' });
    assert.deepStrictEqual([c.status, c.feedback.confirmedAt], ['in_progress', null]);
    assert.ok(await inQueue('needs_reply', t.id));

    // Sorted before support did anything
    const t2 = await open();
    c = await service.customerConfirm(customer.id, t2.id, {});
    assert.deepStrictEqual([c.status, c.progress.title, c.canReply], ['resolved', 'Solved', true]);
    assert.ok(!(await inQueue('needs_reply', t2.id)));
    // Someone else's ticket: not found
    await assert.rejects(service.customerConfirm(order.customerId, t2.id, {}), /not found/);
    // Closed: only the rating is left
    await service.adminSetStatus(authz, admin, t2.id, { status: 'closed' });
    await assert.rejects(service.customerConfirm(customer.id, t2.id, {}), /closed/);
    assert.strictEqual((await service.customerConfirm(customer.id, t2.id, { rating: 5 })).status, 'closed');

    // Shop: its own report, and only the writer may close it
    const s1 = await service.createShopTicket({ viewer, categoryCode: 'shop_supplies', description: LONG });
    made.push(s1.id);
    assert.strictEqual(s1.progress.title, "We've got your report");
    assert.ok(s1.promise);
    const manager = { ...viewer, id: customer.id, role: 'manager' };
    await assert.rejects(service.shopConfirm(manager, s1.id, {}), /Only the person/);
    const s2 = await service.shopConfirm(viewer, s1.id, { rating: 4 });
    assert.deepStrictEqual([s2.status, s2.feedback.rating], ['resolved', 4]);

    // Support asks the shop on a customer ticket: the shop's turn; its answer puts it back on support
    const t3 = await open();
    await models.supportTicket.update({ shopUserId: order.ownerId }, { where: { id: t3.id } });
    await service.adminMessage(authz, admin, t3.id, { channel: 'customer', body: 'Checking' });
    await service.adminMessage(authz, admin, t3.id, { channel: 'shop', body: 'Please check', askShop: true });
    assert.strictEqual((await service.getShopTicket(viewer, t3.id)).progress.turn, 'you');
    const answered = await service.shopReply(viewer, t3.id, { body: 'Found it' });
    assert.strictEqual(answered.progress.turn, 'support');
    assert.strictEqual(answered.feedback.canConfirm, false);
    a = await service.adminGet(authz, admin, t3.id);
    assert.strictEqual(a.nextStep.key, 'tell_customer');
    assert.ok(a.timeSpent.total >= 0);

    // Overview: numbers for everyone, only their zone for zone staff
    const o = await service.adminOverview({ authz, days: 30 });
    assert.ok(o.created >= 4 && o.rating.count >= 3 && o.raisedBy.shop >= 1 && o.topProblems.length);
    const zone = await service.adminOverview({ authz: { isPlatformAdmin: false, zoneId: 999999 }, days: 30 });
    assert.deepStrictEqual([zone.created, zone.now.open], [0, 0]);
    assert.ok(catalog.REPLY_TEMPLATES.length);
    console.log('supportProgress e2e: all checks passed');
  } finally {
    const where = { ticketId: { [Op.in]: made } };
    for (const m of ['supportTicketAttachment', 'supportTicketMessage', 'supportTicketEvent']) await models[m].destroy({ where, force: true });
    await models.supportTicket.destroy({ where: { id: { [Op.in]: made } }, force: true });
    await models.users.destroy({ where: { id: { [Op.in]: [customer.id, adminUser.id] } }, force: true });
  }
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
