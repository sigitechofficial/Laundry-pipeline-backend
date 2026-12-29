'use strict';

/**
 * Where a ticket stands, in plain words: the steps, whose turn it is and what happens next.
 * One place, so the customer app, the shop app and the admin panel never disagree.
 *
 * `awaitingReplySince` is the whole basis of "who is waiting": it is set when the customer or
 * the shop writes to support, and cleared when support answers the person who raised the ticket
 * (or the ticket is solved, closed or handed back to them). Pure functions: no database here.
 */

const catalog = require('./supportCatalog');

const { STATUS, OPEN_STATUSES } = catalog;
const HOUR = 3600000;

const TURN = Object.freeze({ SUPPORT: 'support', YOU: 'you', SHOP: 'shop', DONE: 'done' });

const time = (v) => (v ? new Date(v).getTime() : null);
const isOpen = (t) => OPEN_STATUSES.includes(t.status);

/** The tab the person who raised the ticket reads. */
function raiserChannel(t) {
  return t.raisedBy === 'shop' ? catalog.CHANNEL.SHOP : catalog.CHANNEL.CUSTOMER;
}

function steps(list, solved) {
  const firstTodo = list.findIndex((s) => !s.at);
  return list.map((s, i) => ({
    key: s.key,
    label: s.label,
    at: s.at || null,
    state: solved || s.at ? 'done' : i === firstTodo ? 'current' : 'todo',
  }));
}

/** The person who raised it (a customer, or someone in the shop) reads this. */
function raiserProgress(t, { promise, reopenUntil = null, now = new Date() }) {
  const solvedAt = t.status === STATUS.RESOLVED || t.status === STATUS.CLOSED ? t.resolvedAt || t.closedAt || null : null;
  const solved = !isOpen(t);
  const list = steps(
    [
      { key: 'received', label: 'Received', at: t.createdAt },
      { key: 'working', label: 'Support replied', at: t.firstRespondedAt },
      { key: 'solved', label: 'Solved', at: solvedAt },
    ],
    solved
  );
  const out = (turn, title, detail) => ({ turn, title, detail, steps: list });
  if (t.status === STATUS.CLOSED) return out(TURN.DONE, 'Closed', 'Still need help? Send us a new report.');
  if (t.status === STATUS.RESOLVED) {
    if (t.confirmedAt) return out(TURN.DONE, 'Solved', 'Thanks for telling us it is sorted.');
    if (reopenUntil && new Date(reopenUntil) < now) return out(TURN.DONE, 'Solved', 'Still need help? Send us a new report.');
    return out(TURN.YOU, 'Is it sorted now?', 'We marked this as solved. Tell us if it is, or reply if it is not.');
  }
  if (t.status === STATUS.WAITING_CUSTOMER && t.raisedBy !== 'shop') {
    return out(TURN.YOU, 'We need your reply', 'Answer our last message so we can carry on.');
  }
  if (!t.firstRespondedAt) {
    return out(TURN.SUPPORT, "We've got your report", `We'll reply within ${promise}. You'll get a notification.`);
  }
  // Also set when the shop answered us: say nothing that only fits the raiser's own message.
  if (t.awaitingReplySince) {
    return out(TURN.SUPPORT, "We're working on it", `We'll reply within ${promise}. You'll get a notification.`);
  }
  return out(TURN.SUPPORT, "We're working on it", "Nothing for you to do now. We'll message you here.");
}

/** A customer's ticket support asked the shop about. */
function askedShopProgress(t) {
  const solved = !isOpen(t);
  const list = steps(
    [
      { key: 'asked', label: 'Support asked', at: t.shopAskedAt || t.createdAt },
      { key: 'answered', label: 'You answered', at: t.shopAnsweredAt },
      { key: 'solved', label: 'Solved', at: solved ? t.resolvedAt || t.closedAt || null : null },
    ],
    solved
  );
  if (solved) return { turn: TURN.DONE, title: 'Solved', detail: 'Nothing more for you to do.', steps: list };
  if (!t.shopAnsweredAt) {
    return { turn: TURN.YOU, title: 'Support needs your answer', detail: 'Check the order and tell us what you found. Photos help.', steps: list };
  }
  return { turn: TURN.SUPPORT, title: 'Support has your answer', detail: "Nothing for you to do now. We'll message you here if we need more.", steps: list };
}

function progressFor(t, audience, ctx) {
  if (audience === 'shop' && t.raisedBy !== 'shop') return askedShopProgress(t);
  return raiserProgress(t, ctx);
}

// ─── admin ──────────────────────────────────────────────────────────────────

/** When support must answer by, and whether that has passed. Counted in clock hours. */
function replyClock(t, promiseHours, now = new Date()) {
  if (!isOpen(t) || !t.awaitingReplySince) return { state: 'none', since: null, dueAt: null };
  const hours = Number(promiseHours[t.priority] || promiseHours.normal) || 24;
  const since = time(t.awaitingReplySince);
  const due = since + hours * HOUR;
  const left = due - now.getTime();
  const soon = Math.min(4 * HOUR, (hours * HOUR) / 4);
  return {
    state: left < 0 ? 'overdue' : left <= soon ? 'soon' : 'ok',
    since: new Date(since),
    dueAt: new Date(due),
  };
}

const HOLDER = Object.freeze({ [STATUS.WAITING_CUSTOMER]: 'customer', [STATUS.WAITING_SHOP]: 'shop' });

/**
 * How long the ticket spent with support, the customer and the shop, from its status changes.
 * Time after it was solved does not count.
 */
function timeSpent(t, events = [], now = new Date()) {
  const out = { support: 0, customer: 0, shop: 0, total: 0 };
  let from = time(t.createdAt);
  let holder = 'support';
  const moveTo = (at, next) => {
    if (holder && at > from) out[holder] += at - from;
    from = Math.max(from, at);
    holder = next;
  };
  for (const e of events) {
    if (e.action !== 'status' && e.action !== 'reopened') continue;
    const to = e.toValue ?? e.to;
    const at = time(e.createdAt ?? e.at);
    if (!to || at == null) continue;
    moveTo(at, OPEN_STATUSES.includes(to) ? HOLDER[to] || 'support' : null);
  }
  moveTo(isOpen(t) ? now.getTime() : from, null);
  out.total = out.support + out.customer + out.shop;
  return out;
}

/** The one thing to do next on this ticket. `tab` is the conversation it happens on. */
function nextStep(t, { clock, safety = false, shopReplyBy = null, hasShop = false, lastShopAt = null, now = new Date() } = {}) {
  const who = t.raisedBy === 'shop' ? 'the shop' : 'the customer';
  const person = t.raisedByRole === 'driver' ? 'the driver' : who;
  const tab = raiserChannel(t);
  const step = (key, title, detail, extra = {}) => ({ key, title, detail, tab: null, tone: 'info', ...extra });
  if (t.status === STATUS.CLOSED) return step('closed', 'This ticket is closed', 'Nothing to do.', { tone: 'done' });
  if (t.status === STATUS.RESOLVED) {
    return t.confirmedAt
      ? step('confirmed', `Solved: ${person} said it is sorted`, 'Nothing to do.', { tone: 'done' })
      : step('resolved', 'Solved', `Nothing to do. If it is not sorted, ${person} can reply and it opens again.`, { tone: 'done' });
  }
  const late = clock?.state === 'overdue';
  if (safety && !t.firstRespondedAt) {
    return step('safety', 'Call them now, then reply', 'Someone may be in danger. Check they are safe first.', { tab, tone: 'danger' });
  }
  if (t.awaitingReplySince) {
    if (t.raisedBy !== 'shop' && t.shopAnsweredAt && lastShopAt && time(lastShopAt) >= time(t.awaitingReplySince)) {
      return step('tell_customer', 'The shop answered: tell the customer', 'Read the Shop tab, then write to the customer.', { tab, tone: late ? 'danger' : 'warning' });
    }
    if (t.status === STATUS.WAITING_SHOP) {
      const shopLate = shopReplyBy && new Date(shopReplyBy) < now;
      return shopLate
        ? step('shop_late', 'The shop is late: call or message them', 'Tell the customer it is taking longer.', { tab: 'shop', tone: 'danger' })
        : step('wait_shop', 'Waiting for the shop', 'Let the customer know you are checking with the shop.', { tab, tone: late ? 'danger' : 'info' });
    }
    if (!t.firstRespondedAt) {
      const askShop = hasShop && t.raisedBy !== 'shop' && !t.shopAskedAt;
      return step('first_reply', `Send ${person} a first reply`, askShop ? 'Say you are looking into it. If the shop must check something, ask them on the Shop tab.' : 'Say you are looking into it, or give the answer.', { tab, tone: late ? 'danger' : 'warning' });
    }
    return step('reply', `Answer ${person}`, 'They wrote and are waiting for you.', { tab, tone: late ? 'danger' : 'warning' });
  }
  if (t.status === STATUS.WAITING_CUSTOMER) return step('wait_customer', 'Waiting for the customer', 'Nothing to do until they reply.');
  if (t.status === STATUS.WAITING_SHOP) {
    return shopReplyBy && new Date(shopReplyBy) < now
      ? step('shop_late', 'The shop is late: call or message them', 'Their answer was due.', { tab: 'shop', tone: 'danger' })
      : step('wait_shop', 'Waiting for the shop', 'Nothing to do until they answer.');
  }
  return step('finish', 'Finish it, then resolve', `You have answered ${person}. Do what you promised, then press Resolve ticket.`);
}

module.exports = { TURN, isOpen, raiserChannel, progressFor, replyClock, timeSpent, nextStep };
