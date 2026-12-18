'use strict';

/**
 * Help & support for shops and drivers, against the local database:
 * the Safety queue, the "raised by" role filter, zone staff limits, and which FAQs each app reads.
 * Run: npm run test:staff-help (needs the 20261218100000 migration). Leaves nothing behind.
 */
const assert = require('assert');
const models = require('../models');
const service = require('../services/support/supportTicketService');
const faqService = require('../services/Admin/faqService');

const { supportTicket, supportTicketCategory, FAQ, sequelize } = models;
const TAG = `staff-help-test-${Date.now()}`;
const NO = `SH${String(Date.now()).slice(-6)}`;

(async () => {
  const made = { tickets: [], faqs: [] };
  try {
    const cat = async (code) => supportTicketCategory.findOne({ where: { code } });
    const zone = 9001;
    const base = { source: 'shop_app', status: 'new', lastMessageAt: new Date(), description: TAG, adminUnread: 1, zoneId: zone };
    const add = async (code, extra) => {
      const c = await cat(code);
      assert.ok(c, `category ${code} is seeded`);
      const t = await supportTicket.create({ ...base, categoryId: c.id, categoryCode: code, subject: c.label, priority: c.priority, ...extra });
      t.ticketNumber = `${NO}-${t.id}`;
      await t.save();
      made.tickets.push(t.id);
      return t;
    };
    const accident = await add('shop_accident', { raisedBy: 'shop', raisedByRole: 'driver', raisedByName: 'Test Driver' });
    const abusive = await add('shop_abusive_customer', { raisedBy: 'shop', raisedByRole: 'driver' });
    const late = await add('shop_running_late', { raisedBy: 'shop', raisedByRole: 'manager' });
    const owner = await add('shop_payout', { raisedBy: 'shop', raisedByRole: 'owner' });
    const closedSafety = await add('shop_injury', { raisedBy: 'shop', raisedByRole: 'driver', status: 'closed' });
    const customer = await add('late_delivery', { raisedBy: 'customer', source: 'app' });

    const ids = (r) => r.tickets.map((t) => t.id).filter((id) => made.tickets.includes(id)).sort((a, b) => a - b);
    const platform = { isPlatformAdmin: true };
    const zoneStaff = { isPlatformAdmin: false, zoneId: zone, roleScope: 'zone' };
    const list = (authz, args) => service.adminList({ authz, adminId: 1, zoneId: zone, limit: 100, q: '', ...args });

    // Safety queue: open staff safety reports only (not the closed one, not the late driver).
    assert.deepStrictEqual(ids(await list(platform, { queue: 'safety' })), [accident.id, abusive.id].sort((a, b) => a - b));
    // Shop queue still has every open staff ticket.
    assert.deepStrictEqual(ids(await list(platform, { queue: 'shop' })), [accident.id, abusive.id, late.id, owner.id].sort((a, b) => a - b));
    // Role filter: drivers only; it also keeps customer tickets out.
    assert.deepStrictEqual(ids(await list(platform, { queue: 'all', raisedByRole: 'driver' })), [accident.id, abusive.id].sort((a, b) => a - b));
    assert.deepStrictEqual(ids(await list(platform, { queue: 'all', raisedByRole: 'owner' })), [owner.id]);
    assert.ok(ids(await list(platform, { queue: 'all', raisedByRole: 'boss' })).includes(customer.id), 'unknown role is ignored');
    // Zone staff never see a conduct report, not even in the Safety queue or when they pick the type.
    assert.deepStrictEqual(ids(await list(zoneStaff, { queue: 'safety' })), [accident.id]);
    assert.deepStrictEqual(ids(await list(zoneStaff, { queue: 'all', category: 'shop_abusive_customer' })), []);
    // Search still works next to the zone limit.
    assert.deepStrictEqual(ids(await list(platform, { queue: 'any', q: NO })).length, 6);
    // Counts: the Safety queue is counted, and zone staff get the smaller number.
    const counts = await service.adminQueueCounts({ authz: platform, adminId: 1 });
    const zoneCounts = await service.adminQueueCounts({ authz: zoneStaff, adminId: 1 });
    assert.ok(counts.safety >= 2 && zoneCounts.safety >= 1 && zoneCounts.safety < counts.safety);
    void closedSafety;

    // FAQs: the customer app never gets the staff questions; the shop app gets its own and "all".
    const fc = await faqService.createFAQ({ question: `${TAG} customer`, answer: 'c' });
    const fs = await faqService.createFAQ({ question: `${TAG} shop`, answer: 's', audience: 'shop' });
    const fa = await faqService.createFAQ({ question: `${TAG} all`, answer: 'a', audience: 'all' });
    made.faqs.push(fc.id, fs.id, fa.id);
    assert.strictEqual(fc.audience, 'customer');
    const mine = (rows) => rows.filter((f) => f.question.startsWith(TAG)).map((f) => f.question.replace(`${TAG} `, '')).sort();
    assert.deepStrictEqual(mine(await faqService.getAllFAQs({ audience: 'customer' })), ['all', 'customer']);
    assert.deepStrictEqual(mine(await faqService.getAllFAQs({ audience: 'shop' })), ['all', 'shop']);
    assert.deepStrictEqual(mine(await faqService.getAllFAQs({ audience: 'any' })), ['all', 'customer', 'shop']);
    await assert.rejects(() => faqService.createFAQ({ question: `${TAG} bad`, answer: 'x', audience: 'drivers' }), /Audience/);
    const moved = await faqService.updateFAQ(fc.id, { audience: 'shop' });
    assert.strictEqual(moved.audience, 'shop');
    const kept = await faqService.updateFAQ(fc.id, { answer: 'changed' });
    assert.strictEqual(kept.audience, 'shop', 'an edit without audience keeps it');
    // Switched-off staff questions are not shown.
    await faqService.toggleFAQStatus(fs.id);
    assert.deepStrictEqual(mine(await faqService.getAllFAQs({ audience: 'shop', status: true })), ['all', 'customer']);

    console.log('staffHelpSupport e2e: all checks passed');
  } finally {
    if (made.tickets.length) await supportTicket.destroy({ where: { id: made.tickets }, force: true });
    if (made.faqs.length) await FAQ.destroy({ where: { id: made.faqs }, force: true });
    await sequelize.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
