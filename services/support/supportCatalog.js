'use strict';

/**
 * Support tickets: fixed vocabularies and the starting list of problem types.
 *
 * Problem types live in support_ticket_categories so admins can rename, reorder or switch
 * them off; this file is only the seed and the code-side rules (statuses, priorities,
 * which problems an order in a given state may report).
 */

const STATUS = Object.freeze({
  NEW: 'new',
  ASSIGNED: 'assigned',
  IN_PROGRESS: 'in_progress',
  WAITING_CUSTOMER: 'waiting_customer',
  WAITING_SHOP: 'waiting_shop',
  RESOLVED: 'resolved',
  CLOSED: 'closed',
});

const STATUS_LABELS = Object.freeze({
  new: 'New',
  assigned: 'Assigned',
  in_progress: 'In progress',
  waiting_customer: 'Waiting on customer',
  waiting_shop: 'Waiting on shop',
  resolved: 'Resolved',
  closed: 'Closed',
});

/** Customer-facing wording (the customer never sees "Assigned" vs "New"). */
const CUSTOMER_STATUS_LABELS = Object.freeze({
  new: 'Received',
  assigned: 'Received',
  in_progress: 'In progress',
  waiting_customer: 'Waiting for your reply',
  waiting_shop: 'In progress',
  resolved: 'Resolved',
  closed: 'Closed',
});

const OPEN_STATUSES = Object.freeze([
  STATUS.NEW,
  STATUS.ASSIGNED,
  STATUS.IN_PROGRESS,
  STATUS.WAITING_CUSTOMER,
  STATUS.WAITING_SHOP,
]);

const PRIORITIES = Object.freeze(['urgent', 'high', 'normal', 'low']);
const PRIORITY_LABELS = Object.freeze({ urgent: 'Urgent', high: 'High', normal: 'Normal', low: 'Low' });

/** Conversation tabs. customer → customer app; shop → shop app; internal → staff only. */
const CHANNEL = Object.freeze({ CUSTOMER: 'customer', SHOP: 'shop', INTERNAL: 'internal' });

const SOURCES = Object.freeze(['app', 'website', 'shop_app', 'phone', 'email', 'admin']);
const SOURCE_LABELS = Object.freeze({
  app: 'Customer app',
  website: 'Website',
  shop_app: 'Shop app',
  phone: 'Phone',
  email: 'Email',
  admin: 'Admin',
});

const CONTACT_PREFERENCES = Object.freeze(['app', 'email', 'phone']);

/** Report windows: which setting a problem type's deadline comes from. */
const WINDOW = Object.freeze({ MISSING: 'missing', DAMAGE: 'damage', BILLING: 'billing' });

/** Order states that decide which problem groups are offered. */
const ORDER_STAGE = Object.freeze({ DELIVERED: 'delivered', IN_PROGRESS: 'in_progress', CANCELLED: 'cancelled' });

const DELIVERED_STATUS_IDS = Object.freeze([16, 17, 21, 22, 23]);
const CANCELLED_STATUS_ID = 19;

function orderStageOf(bookingStatusId) {
  const id = Number(bookingStatusId);
  if (id === CANCELLED_STATUS_ID) return ORDER_STAGE.CANCELLED;
  if (DELIVERED_STATUS_IDS.includes(id)) return ORDER_STAGE.DELIVERED;
  return ORDER_STAGE.IN_PROGRESS;
}

/**
 * Which problem groups an order in this stage may report.
 * Items can only be reported once delivered; a cancelled order only has payment/fee problems.
 */
const GROUPS_BY_STAGE = Object.freeze({
  delivered: ['items', 'delivery', 'payment', 'account', 'other'],
  in_progress: ['delivery', 'payment', 'account', 'other'],
  cancelled: ['payment', 'other'],
});

function groupAllowedForStage(groupCode, stage) {
  return (GROUPS_BY_STAGE[stage] || []).includes(groupCode);
}

/**
 * Catch-all types ("Other"): offered with an order in any stage and without one, and the
 * order is optional. Free text plus optional photos. Never merged into another open ticket
 * on the same order (two different "other" problems are two tickets).
 */
const ANY_ORDER_CODES = Object.freeze(['other', 'shop_other']);

function isAnyOrderCategory(c) {
  return ANY_ORDER_CODES.includes(String(c?.code || ''));
}

/** Short name staff see for a type (the customer sees the full label). */
const ADMIN_SHORT_LABELS = Object.freeze({ other: 'Other' });

/** Ticket subject for a type: "Other" rather than the customer-facing "Other — something not listed". */
function subjectFor(c) {
  return ADMIN_SHORT_LABELS[c?.code] || c?.label || '';
}

const GROUP_LABELS = Object.freeze({
  items: 'Items',
  delivery: 'Collection and delivery',
  payment: 'Payment and bill',
  account: 'Account, plans and app',
  other: 'Other',
  shop: 'Shop issues',
});

/**
 * Starting problem types (section 3 of the plan). Seeded once; admins edit them afterwards.
 * needsOrder: an order must be picked. needsItems: invoice lines are ticked.
 * minPhotos: photos required on submit. windowKind: which report-window setting applies.
 */
const SEED_CATEGORIES = Object.freeze([
  // Items
  { code: 'item_missing', groupCode: 'items', label: 'Item missing', priority: 'high', team: 'support_shop', needsOrder: true, needsItems: true, minPhotos: 0, windowKind: WINDOW.MISSING, hint: 'Tick the item that did not come back.' },
  { code: 'item_damaged', groupCode: 'items', label: 'Item damaged, shrunk or colour ran', priority: 'high', team: 'support_shop', needsOrder: true, needsItems: true, minPhotos: 1, windowKind: WINDOW.DAMAGE, hint: 'Add 1–5 photos and say when you noticed it.' },
  { code: 'poor_quality', groupCode: 'items', label: 'Stain not removed / poor quality', priority: 'normal', team: 'support_shop', needsOrder: true, needsItems: true, minPhotos: 1, windowKind: WINDOW.DAMAGE, hint: 'Add a photo of the stain or problem.' },
  { code: 'wrong_item', groupCode: 'items', label: 'Wrong item returned', priority: 'high', team: 'support_shop', needsOrder: true, needsItems: false, minPhotos: 1, windowKind: WINDOW.MISSING, hint: 'Add a photo of the item and its tag number if it has one.' },
  { code: 'item_in_pocket', groupCode: 'items', label: 'Item left in a pocket', priority: 'high', team: 'support_shop', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: WINDOW.MISSING, hint: 'Tell us what was in the pocket.' },
  // Collection and delivery
  { code: 'driver_no_show', groupCode: 'delivery', label: 'Driver did not come / missed slot', priority: 'high', team: 'operations', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: null },
  { code: 'late_delivery', groupCode: 'delivery', label: 'Late delivery', priority: 'normal', team: 'operations', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: null },
  { code: 'not_received', groupCode: 'delivery', label: 'Marked delivered but not received', priority: 'urgent', team: 'operations', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: WINDOW.MISSING },
  { code: 'driver_behaviour', groupCode: 'delivery', label: 'Driver behaviour / safety', priority: 'urgent', team: 'supervisor', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: null, hint: 'Tell us what happened and when.' },
  // Payment and bill
  { code: 'charged_twice', groupCode: 'payment', label: 'Charged twice', priority: 'urgent', team: 'finance', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: WINDOW.BILLING, hint: 'A photo of your bank statement helps.' },
  { code: 'bill_wrong', groupCode: 'payment', label: 'Bill too high / wrong item count', priority: 'normal', team: 'finance', needsOrder: true, needsItems: true, minPhotos: 0, windowKind: WINDOW.BILLING, hint: 'Tick the line that is wrong.' },
  { code: 'promo_not_applied', groupCode: 'payment', label: 'Promo, coupon or cashback not applied', priority: 'normal', team: 'finance', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: WINDOW.BILLING, hint: 'Tell us the code.' },
  { code: 'fee_dispute', groupCode: 'payment', label: 'Disputing a cancel, reschedule, no-show, on-hold or unpaid fee', priority: 'normal', team: 'finance', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: WINDOW.BILLING, hint: 'Tell us which fee and why.' },
  { code: 'refund_status', groupCode: 'payment', label: 'Where is my refund?', priority: 'normal', team: 'finance', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: null },
  // Account, plans and app
  { code: 'recurring_plan', groupCode: 'account', label: 'Recurring plan problem', priority: 'normal', team: 'operations', needsOrder: false, needsItems: false, minPhotos: 0, windowKind: null },
  { code: 'sign_in', groupCode: 'account', label: "Can't sign in / no code received", priority: 'normal', team: 'support', needsOrder: false, needsItems: false, minPhotos: 0, windowKind: null },
  { code: 'delete_account', groupCode: 'account', label: 'Delete my account or data (GDPR)', priority: 'normal', team: 'support', needsOrder: false, needsItems: false, minPhotos: 0, windowKind: null },
  { code: 'app_bug', groupCode: 'account', label: 'App or website bug', priority: 'low', team: 'tech', needsOrder: false, needsItems: false, minPhotos: 0, windowKind: null, hint: 'A screenshot helps.' },
  { code: 'feedback', groupCode: 'account', label: 'Feedback or suggestion', priority: 'low', team: 'support', needsOrder: false, needsItems: false, minPhotos: 0, windowKind: null },
  // Other (catch-all; with or without an order, any order stage)
  { code: 'other', groupCode: 'other', label: 'Other — something not listed', priority: 'normal', team: 'support', needsOrder: false, needsItems: false, minPhotos: 0, windowKind: null, hint: 'Tell us what happened. You can add photos.' },
  // Shop app
  { code: 'shop_customer_not_home', groupCode: 'shop', label: 'Customer not home', priority: 'normal', team: 'operations', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop' },
  { code: 'shop_bag_mismatch', groupCode: 'shop', label: 'Items missing or extra in the bag', priority: 'high', team: 'support_shop', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop' },
  { code: 'shop_abusive_customer', groupCode: 'shop', label: 'Abusive customer', priority: 'urgent', team: 'supervisor', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop' },
  { code: 'shop_payout', groupCode: 'shop', label: 'Payout or earnings problem', priority: 'normal', team: 'finance', needsOrder: false, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop' },
  { code: 'shop_app_bug', groupCode: 'shop', label: 'App bug', priority: 'low', team: 'tech', needsOrder: false, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop' },
  { code: 'shop_other', groupCode: 'shop', label: 'Something else', priority: 'normal', team: 'support', needsOrder: false, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop' },
]);

/** Ticket number shown everywhere: JDC-T-10001, JDC-T-10002, … */
function ticketNumberFor(id) {
  return `JDC-T-${10000 + Number(id)}`;
}

/** Plain-English reply promise for a number of support hours. */
function promiseText(hours) {
  const h = Math.max(1, Math.round(Number(hours) || 0));
  if (h % 24 === 0) {
    const d = h / 24;
    return `${d} working day${d === 1 ? '' : 's'}`;
  }
  return `${h} working hour${h === 1 ? '' : 's'}`;
}

module.exports = {
  STATUS,
  STATUS_LABELS,
  CUSTOMER_STATUS_LABELS,
  OPEN_STATUSES,
  PRIORITIES,
  PRIORITY_LABELS,
  CHANNEL,
  SOURCES,
  SOURCE_LABELS,
  CONTACT_PREFERENCES,
  WINDOW,
  ORDER_STAGE,
  DELIVERED_STATUS_IDS,
  CANCELLED_STATUS_ID,
  GROUPS_BY_STAGE,
  GROUP_LABELS,
  ANY_ORDER_CODES,
  ADMIN_SHORT_LABELS,
  isAnyOrderCategory,
  subjectFor,
  SEED_CATEGORIES,
  orderStageOf,
  groupAllowedForStage,
  ticketNumberFor,
  promiseText,
};
