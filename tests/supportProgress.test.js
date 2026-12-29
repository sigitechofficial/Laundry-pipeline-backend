'use strict';

/** Where a ticket stands: what the customer / shop reads, support's reply clock and next step. */
const assert = require('assert');
const p = require('../services/support/supportProgress');

const now = new Date('2026-12-29T12:00:00Z');
const at = (h) => new Date(now.getTime() - h * 3600000);
const base = { raisedBy: 'customer', status: 'new', priority: 'normal', createdAt: at(10), awaitingReplySince: at(10) };
const ctx = { promise: '4 working hours', now };
const cust = (x, c = {}) => p.progressFor({ ...base, ...x }, 'customer', { ...ctx, ...c });
const states = (r) => r.steps.map((s) => s.state).join(',');

// Customer: new → answered → our turn / their turn → solved
let r = cust({});
assert.strictEqual(r.turn, 'support');
assert.ok(r.detail.includes('4 working hours'));
assert.strictEqual(states(r), 'done,current,todo');
r = cust({ status: 'in_progress', firstRespondedAt: at(8), awaitingReplySince: null });
assert.strictEqual(r.title, "We're working on it");
assert.strictEqual(states(r), 'done,done,current');
r = cust({ status: 'in_progress', firstRespondedAt: at(8), awaitingReplySince: at(1) });
assert.ok(r.title === "We're working on it" && r.detail.includes('4 working hours'));
assert.strictEqual(cust({ status: 'waiting_customer', firstRespondedAt: at(8), awaitingReplySince: null }).turn, 'you');
// The shop is never named to the customer.
for (const status of ['new', 'assigned', 'in_progress', 'waiting_shop', 'waiting_customer', 'resolved', 'closed']) {
  assert.ok(!/shop/i.test(JSON.stringify(cust({ status, firstRespondedAt: at(8) }))), status);
}
const solved = { status: 'resolved', firstRespondedAt: at(8), resolvedAt: at(2), awaitingReplySince: null };
r = cust(solved, { reopenUntil: at(-100) });
assert.strictEqual(r.title, 'Is it sorted now?');
assert.strictEqual(states(r), 'done,done,done');
assert.strictEqual(cust(solved, { reopenUntil: at(1) }).turn, 'done');
assert.strictEqual(cust({ ...solved, confirmedAt: at(1) }, { reopenUntil: at(-100) }).turn, 'done');
assert.strictEqual(states(cust({ status: 'closed', closedAt: at(1) })), 'done,done,done');

// The shop: asked → answered; a driver's own report reads like a customer's
const asked = { ...base, shopAskedAt: at(5), status: 'waiting_shop' };
assert.strictEqual(p.progressFor(asked, 'shop', ctx).turn, 'you');
assert.strictEqual(p.progressFor({ ...asked, shopAnsweredAt: at(1), status: 'in_progress' }, 'shop', ctx).turn, 'support');
assert.strictEqual(p.progressFor({ ...base, raisedBy: 'shop' }, 'shop', ctx).title, "We've got your report");

// Reply clock
const hours = { urgent: 1, high: 4, normal: 24, low: 48 };
assert.strictEqual(p.replyClock(base, hours, now).state, 'ok');
assert.strictEqual(p.replyClock({ ...base, awaitingReplySince: at(21) }, hours, now).state, 'soon');
assert.strictEqual(p.replyClock({ ...base, awaitingReplySince: at(25) }, hours, now).state, 'overdue');
assert.strictEqual(p.replyClock({ ...base, priority: 'urgent', awaitingReplySince: at(0.5) }, hours, now).state, 'ok');
assert.strictEqual(p.replyClock({ ...base, priority: 'urgent', awaitingReplySince: at(2) }, hours, now).state, 'overdue');
assert.strictEqual(p.replyClock({ ...base, awaitingReplySince: null }, hours, now).state, 'none');
assert.strictEqual(p.replyClock({ ...base, status: 'closed' }, hours, now).state, 'none');

// Time with each side; nothing counts after it was solved, and it starts again when reopened
const ev = (action, toValue, h) => ({ action, toValue, createdAt: at(h) });
let s = p.timeSpent({ ...base, status: 'resolved' }, [ev('created', 'new', 10), ev('status', 'waiting_shop', 8), ev('status', 'in_progress', 5), ev('status', 'waiting_customer', 4), ev('status', 'resolved', 3)], now);
assert.deepStrictEqual([s.support, s.shop, s.customer, s.total].map((x) => x / 3600000), [3, 3, 1, 7]);
s = p.timeSpent({ ...base, status: 'in_progress' }, [ev('status', 'resolved', 8), ev('reopened', 'in_progress', 1)], now);
assert.strictEqual(s.total / 3600000, 3);

// Next step for staff
const step = (x, c = {}) => p.nextStep({ ...base, ...x }, { clock: p.replyClock({ ...base, ...x }, hours, now), now, ...c });
assert.strictEqual(step({}).key, 'first_reply');
assert.strictEqual(step({ awaitingReplySince: at(30) }).tone, 'danger');
assert.strictEqual(step({ firstRespondedAt: at(8) }).key, 'reply');
assert.strictEqual(step({ raisedBy: 'shop', raisedByRole: 'driver', firstRespondedAt: at(8) }).title, 'Answer the driver');
assert.strictEqual(step({ raisedBy: 'shop', raisedByRole: 'driver' }, { safety: true }).key, 'safety');
assert.strictEqual(step({ firstRespondedAt: at(8), awaitingReplySince: at(1), shopAnsweredAt: at(1), status: 'in_progress' }, { lastShopAt: at(1) }).key, 'tell_customer');
assert.strictEqual(step({ status: 'waiting_shop', awaitingReplySince: null, firstRespondedAt: at(8) }, { shopReplyBy: at(1) }).key, 'shop_late');
assert.strictEqual(step({ status: 'waiting_shop', awaitingReplySince: null, firstRespondedAt: at(8) }, { shopReplyBy: at(-1) }).key, 'wait_shop');
assert.strictEqual(step({ status: 'waiting_customer', awaitingReplySince: null, firstRespondedAt: at(8) }).key, 'wait_customer');
assert.strictEqual(step({ status: 'in_progress', awaitingReplySince: null, firstRespondedAt: at(8) }).key, 'finish');
assert.strictEqual(step({ status: 'resolved', confirmedAt: at(1), awaitingReplySince: null }).key, 'confirmed');

// Ready-made replies: known tabs and groups, only the two placeholders
const catalog = require('../services/support/supportCatalog');
for (const t of catalog.REPLY_TEMPLATES) {
  assert.ok(['customer', 'shop'].includes(t.channel), t.key);
  for (const g of t.groups || []) assert.ok(catalog.GROUP_LABELS[g], `${t.key} ${g}`);
  assert.ok(!/\{(?!name\}|order\})/.test(t.body), t.key);
}
console.log('supportProgress: all checks passed');
