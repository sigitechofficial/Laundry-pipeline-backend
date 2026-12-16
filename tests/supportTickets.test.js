'use strict';

/**
 * Support tickets: pure rules (no database). Statuses, order-stage rules, report windows,
 * ticked items, signed photo links, route permission, email template.
 */

const assert = require('assert');

require('./stubSequelizeModels').install();
process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || 'test-secret';

const catalog = require('../services/support/supportCatalog');
const files = require('../services/support/supportFiles');
const service = require('../services/support/supportTicketService');
const { resolveAdminFeatureKey } = require('../utils/adminRoutePermissions');
const generateSupportTicketTemplate = require('../helper/email/templates/supportTicket');
const { DEFINITIONS } = require('../services/Admin/runtimeSettingsService');
const { ADMIN_ALERT_TYPE_KEYS } = require('../constants/adminAlertTypes');

// Ticket numbers and promise wording
assert.strictEqual(catalog.ticketNumberFor(1), 'JDC-T-10001');
assert.strictEqual(catalog.promiseText(2), '2 working hours');
assert.strictEqual(catalog.promiseText(1), '1 working hour');
assert.strictEqual(catalog.promiseText(24), '1 working day');
assert.strictEqual(catalog.promiseText(72), '3 working days');

// Order stages: items only after delivery; cancelled → payment only
assert.strictEqual(catalog.orderStageOf(17), 'delivered');
assert.strictEqual(catalog.orderStageOf(16), 'delivered');
assert.strictEqual(catalog.orderStageOf(19), 'cancelled');
assert.strictEqual(catalog.orderStageOf(11), 'in_progress');
assert.ok(catalog.groupAllowedForStage('items', 'delivered'));
assert.ok(!catalog.groupAllowedForStage('items', 'in_progress'));
assert.ok(catalog.groupAllowedForStage('delivery', 'in_progress'));
assert.ok(catalog.groupAllowedForStage('payment', 'cancelled'));
assert.ok(!catalog.groupAllowedForStage('delivery', 'cancelled'));

// Seed: unique codes, 20 customer (incl. Other) + 37 staff types, valid priorities, photos required for damage/stain
const codes = catalog.SEED_CATEGORIES.map((c) => c.code);
assert.strictEqual(new Set(codes).size, codes.length);
assert.strictEqual(catalog.SEED_CATEGORIES.filter((c) => (c.audience || 'customer') === 'customer').length, 20);
assert.strictEqual(catalog.SEED_CATEGORIES.filter((c) => c.audience === 'shop').length, 37);
for (const c of catalog.SEED_CATEGORIES) {
  assert.ok(catalog.PRIORITIES.includes(c.priority), c.code);
  assert.ok(c.code.length <= 40 && c.label.length <= 120, c.code);
}
const byCode = Object.fromEntries(catalog.SEED_CATEGORIES.map((c) => [c.code, c]));
assert.strictEqual(byCode.item_damaged.minPhotos, 1);
assert.strictEqual(byCode.poor_quality.minPhotos, 1);
assert.strictEqual(byCode.charged_twice.priority, 'urgent');
assert.strictEqual(byCode.not_received.priority, 'urgent');

// "Other": customer catch-all with or without an order, any stage; shop_other likewise
assert.deepStrictEqual(
  { group: byCode.other.groupCode, needsOrder: byCode.other.needsOrder, needsItems: byCode.other.needsItems, minPhotos: byCode.other.minPhotos },
  { group: 'other', needsOrder: false, needsItems: false, minPhotos: 0 }
);
for (const stage of ['delivered', 'in_progress', 'cancelled']) assert.ok(catalog.groupAllowedForStage('other', stage), stage);
assert.ok(catalog.isAnyOrderCategory(byCode.other) && catalog.isAnyOrderCategory(byCode.shop_other));
assert.ok(!catalog.isAnyOrderCategory(byCode.feedback));
assert.strictEqual(catalog.subjectFor(byCode.other), 'Other');
assert.strictEqual(catalog.subjectFor(byCode.item_missing), 'Item missing');
assert.strictEqual(catalog.GROUP_LABELS.other, 'Other');
{
  const rows = catalog.SEED_CATEGORIES.map((c, i) => ({ id: i + 1, ...c, audience: c.audience || 'customer' }));
  const customerRows = rows.filter((c) => c.audience === 'customer');
  const shopRows = rows.filter((c) => c.audience === 'shop');
  const listFor = (list, stage) => service.filterCategoriesForStage(list.map((c) => service.categoryJson(c, stage)), stage);
  // No order: everything, Other included
  assert.ok(listFor(customerRows, null).some((c) => c.code === 'other'));
  assert.strictEqual(listFor(customerRows, null).length, 20);
  for (const stage of ['delivered', 'in_progress', 'cancelled']) {
    const list = listFor(customerRows, stage);
    const other = list.find((c) => c.code === 'other');
    assert.ok(other, `Other offered for a ${stage} order`);
    assert.strictEqual(other.orderOptional, true);
    assert.strictEqual(other.needsOrder, false);
    assert.strictEqual(other.shortLabel, 'Other');
    // Still no account-only types (sign in, delete account) with an order
    assert.ok(!list.some((c) => c.code === 'sign_in'), stage);
  }
  assert.deepStrictEqual([...new Set(listFor(customerRows, 'cancelled').map((c) => c.group))].sort(), ['other', 'payment']);
  assert.ok(listFor(customerRows, 'in_progress').every((c) => c.group !== 'items'));
  // Shop: shop_other may carry an order; other shop types unchanged
  const shopOther = listFor(shopRows, null).find((c) => c.code === 'shop_other');
  assert.strictEqual(shopOther.orderOptional, true);
  assert.strictEqual(listFor(shopRows, null).find((c) => c.code === 'shop_staff_problem').orderOptional, false);
  assert.strictEqual(listFor(shopRows, null).find((c) => c.code === 'shop_customer_not_home').orderOptional, false);
}

// Report windows: late reports are flagged, never refused
const cfg = { windowHours: { missing: 72, damage: 168, billing: 60 * 24 } };
const now = new Date('2026-12-07T12:00:00Z');
const delivered = (h) => ({ deliveryCompletedAt: new Date(now - h * 3600000), createdAt: new Date(now - (h + 48) * 3600000) });
assert.deepStrictEqual(service.windowCheck(byCode.item_missing, delivered(71), cfg, now), { late: false, reason: null });
assert.strictEqual(service.windowCheck(byCode.item_missing, delivered(73), cfg, now).late, true);
assert.strictEqual(service.windowCheck(byCode.item_damaged, delivered(100), cfg, now).late, false);
assert.match(service.windowCheck(byCode.item_damaged, delivered(200), cfg, now).reason, /7 days window from delivery/);
assert.strictEqual(service.windowCheck(byCode.bill_wrong, { createdAt: new Date(now - 59 * 86400000) }, cfg, now).late, false);
assert.match(service.windowCheck(byCode.bill_wrong, { createdAt: new Date(now - 61 * 86400000) }, cfg, now).reason, /60 days window from the order/);
assert.strictEqual(service.windowCheck(byCode.app_bug, delivered(9999), cfg, now).late, false);
assert.strictEqual(service.windowCheck(byCode.item_missing, null, cfg, now).late, false);

// Ticked items: only the order's lines, qty capped to the invoice qty, at least one required
const lines = [{ id: 10, name: 'Shirt', service: 'Wash & iron', qty: 2 }, { id: 11, name: 'Duvet', service: 'Dry clean', qty: 1 }];
assert.deepStrictEqual(service.pickItems({ needsItems: true }, [{ id: 10, qty: 9 }, { id: 99 }], lines), [{ id: 10, name: 'Shirt', service: 'Wash & iron', qty: 2 }]);
assert.throws(() => service.pickItems({ needsItems: true }, [{ id: 99 }], lines), /tick/);
assert.strictEqual(service.pickItems({ needsItems: false }, [], lines), null);

// Signed photo links: right id + unexpired + untampered only
const link = files.signedPath(42, { now: now.getTime() });
const q = new URLSearchParams(link.split('?')[1]);
assert.ok(link.startsWith('support/files/42?'));
assert.ok(files.verifySignature(42, q.get('e'), q.get('s'), { now: now.getTime() }));
assert.ok(!files.verifySignature(43, q.get('e'), q.get('s'), { now: now.getTime() }));
assert.ok(!files.verifySignature(42, q.get('e'), 'x' + q.get('s').slice(1), { now: now.getTime() }));
assert.ok(!files.verifySignature(42, q.get('e'), q.get('s'), { now: now.getTime() + 16 * 60000 }));
assert.ok(!files.storedPath('../../etc/passwd').includes('..'));
assert.ok(files.isAcceptedImage({ mimetype: 'image/heic', originalname: 'a.heic' }));
assert.ok(files.isAcceptedImage({ mimetype: 'application/octet-stream', originalname: 'a.jpg' }));
assert.ok(!files.isAcceptedImage({ mimetype: 'application/pdf', originalname: 'a.pdf' }));

// Admin permission: every ticket route needs the Support Tickets feature
assert.strictEqual(resolveAdminFeatureKey('/supportTickets'), 'supportTickets');
assert.strictEqual(resolveAdminFeatureKey('/supportTickets/12/status'), 'supportTickets');

// Settings and alert type exist
for (const k of ['supportTicketsEnabled', 'supportWindowMissingHours', 'supportWindowDamageHours', 'supportWindowBillingDays', 'supportReopenDays', 'supportShopReplyHours', 'supportMaxPhotos', 'supportPromiseHighHours']) {
  assert.ok(DEFINITIONS[k] && DEFINITIONS[k].group === 'support', k);
}
assert.strictEqual(DEFINITIONS.supportWindowMissingHours.defaultValue, 72);
assert.strictEqual(DEFINITIONS.supportWindowDamageHours.defaultValue, 168);
assert.strictEqual(DEFINITIONS.supportWindowBillingDays.defaultValue, 60);
assert.ok(ADMIN_ALERT_TYPE_KEYS.includes('support_ticket'));

// Email: escaped, right subject per kind
const mail = generateSupportTicketTemplate({ kind: 'reply', userName: '<b>Ann</b>', ticketNumber: 'JDC-T-10001', message: 'Hi <script>' });
assert.strictEqual(mail.subject, 'New reply on your ticket JDC-T-10001');
assert.ok(!mail.html.includes('<script>') && mail.html.includes('&lt;script&gt;') && mail.html.includes('&lt;b&gt;Ann'));
assert.match(generateSupportTicketTemplate({ kind: 'created', ticketNumber: 'JDC-T-1', promise: '8 working hours' }).html, /8 working hours/);
assert.match(generateSupportTicketTemplate({ kind: 'resolved', ticketNumber: 'JDC-T-1', reopenDays: 7 }).html, /within 7 days/);
{
  const c = generateSupportTicketTemplate({ kind: 'compensation', ticketNumber: 'JDC-T-7', message: "We've added £8 credit to your account." });
  assert.strictEqual(c.subject, 'An update on your ticket JDC-T-7');
  assert.match(c.html, /added £8 credit/);
}

assert.strictEqual(service.maskEmail('customer2@qa.example.test'), 'cu•••••••@qa.example.test');

console.log('supportTickets.test.js passed');
