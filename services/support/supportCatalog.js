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

/**
 * Staff types where an order helps but is not always there (a crash between two jobs).
 * Unlike ANY_ORDER_CODES these are named problems, so they keep their own label.
 */
const ORDER_OPTIONAL_CODES = Object.freeze([
  'shop_accident',
  'shop_injury',
  'shop_theft',
  'shop_vehicle_breakdown',
  'shop_running_late',
  'shop_printing',
  'shop_tracking_problem',
  'shop_payout',
  'shop_app_bug',
  'shop_parking_fine',
]);

/**
 * Staff reports about someone's safety. Support sees them in their own "Safety" queue; the
 * apps put them first, with a call button.
 */
const SAFETY_CODES = Object.freeze([
  'shop_accident',
  'shop_injury',
  'shop_abusive_customer',
  'shop_unsafe_address',
  'shop_theft',
]);

function isOrderOptional(c) {
  return isAnyOrderCategory(c) || ORDER_OPTIONAL_CODES.includes(String(c?.code || ''));
}

/** Who may report a staff type. Not listed: everyone (owner, manager, driver). */
const STAFF_ROLES = Object.freeze({ OWNER: 'owner', MANAGER: 'manager', DRIVER: 'driver' });
const STAFF_ROLE_LABELS = Object.freeze({ owner: 'Owner', manager: 'Manager', driver: 'Driver' });
const ROLES_BY_CODE = Object.freeze({
  shop_payout: ['owner', 'manager'],
  shop_invoice_wrong: ['owner', 'manager'],
  shop_details_change: ['owner', 'manager'],
  shop_team_access: ['owner', 'manager'],
  shop_staff_problem: ['manager', 'driver'],
});

function staffRoleMayReport(code, role) {
  const roles = ROLES_BY_CODE[code];
  return !roles || roles.includes(role);
}

/**
 * Between the person who wrote it and support only: the shop's owner and managers do not
 * see these in their list, because the ticket may be about them.
 */
const PRIVATE_STAFF_CODES = Object.freeze(['shop_staff_problem']);

/** About a person's conduct (supervisor team): platform staff only, never zone staff. */
const PLATFORM_ONLY_CODES = Object.freeze(['driver_behaviour', 'shop_abusive_customer', 'shop_staff_problem']);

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
  shop_safety: 'Safety and emergency',
  shop_visit: 'Collection and delivery',
  shop_items: 'Bags and items',
  shop_money: 'Payment and invoice',
  shop_app: 'App, account and team',
  shop: 'Something else',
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
  // Shop app: owners, managers and drivers (ROLES_BY_CODE narrows a few)
  { code: 'shop_accident', groupCode: 'shop_safety', label: 'Accident or vehicle damage', priority: 'urgent', team: 'operations', needsOrder: false, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Say where you are and if anyone is hurt. Add photos when it is safe.' },
  { code: 'shop_injury', groupCode: 'shop_safety', label: 'I am hurt or unwell', priority: 'urgent', team: 'operations', needsOrder: false, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Say where you are and if you can finish your jobs.' },
  { code: 'shop_abusive_customer', groupCode: 'shop_safety', label: 'Abusive customer', priority: 'urgent', team: 'supervisor', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Leave if you feel unsafe. Then tell us what was said or done.' },
  { code: 'shop_unsafe_address', groupCode: 'shop_safety', label: 'Unsafe address, dog or threat', priority: 'urgent', team: 'operations', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Do not go in. Tell us what is unsafe.' },
  { code: 'shop_theft', groupCode: 'shop_safety', label: 'Bags, money or vehicle stolen', priority: 'urgent', team: 'operations', needsOrder: false, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Say what was taken, where and when.' },
  { code: 'shop_customer_not_home', groupCode: 'shop_visit', label: 'Customer not home', priority: 'normal', team: 'operations', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Say how long you waited and if you called.' },
  { code: 'shop_wrong_address', groupCode: 'shop_visit', label: 'Wrong or incomplete address', priority: 'high', team: 'operations', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Tell us what is wrong with the address.' },
  { code: 'shop_no_access', groupCode: 'shop_visit', label: "Can't get in (gate, code, parking)", priority: 'high', team: 'operations', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Tell us what you need: a code, a flat number or a place to park.' },
  { code: 'shop_customer_unreachable', groupCode: 'shop_visit', label: 'Customer not answering calls', priority: 'normal', team: 'operations', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Say how many times you called.' },
  { code: 'shop_wants_other_time', groupCode: 'shop_visit', label: 'Customer wants another time', priority: 'normal', team: 'operations', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Tell us the day and time the customer asked for.' },
  { code: 'shop_customer_refused', groupCode: 'shop_visit', label: 'Customer refused or wants to cancel', priority: 'high', team: 'operations', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Tell us the reason the customer gave.' },
  { code: 'shop_not_received_claim', groupCode: 'shop_visit', label: 'Customer says it was not delivered', priority: 'urgent', team: 'operations', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Say where you left it and who took it. Add your photo if you have one.' },
  { code: 'shop_extra_items', groupCode: 'shop_visit', label: 'Customer wants to add or take back items', priority: 'normal', team: 'operations', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Say what the customer wants to add or keep, and how many bags you now have.' },
  { code: 'shop_change_address', groupCode: 'shop_visit', label: 'Customer wants another address', priority: 'high', team: 'operations', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Write the new address the customer gave you. Do not go there until support agrees.' },
  { code: 'shop_running_late', groupCode: 'shop_visit', label: 'Running late or stuck in traffic', priority: 'high', team: 'operations', needsOrder: false, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Tell us how late you will be.' },
  { code: 'shop_vehicle_breakdown', groupCode: 'shop_visit', label: 'Vehicle broke down', priority: 'high', team: 'operations', needsOrder: false, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Say where you are and which orders are with you.' },
  { code: 'shop_cannot_do_job', groupCode: 'shop_visit', label: "I can't do this job", priority: 'high', team: 'operations', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Tell us why, so someone else can take it.' },
  { code: 'shop_closed', groupCode: 'shop_visit', label: "Shop closed or won't take the bags", priority: 'high', team: 'operations', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Say which shop and that the bags are still with you.' },
  { code: 'shop_bag_mismatch', groupCode: 'shop_items', label: 'Items missing or extra in the bag', priority: 'high', team: 'support_shop', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Say what you counted and what the order says.' },
  { code: 'shop_bag_lost', groupCode: 'shop_items', label: 'Bag or item lost', priority: 'urgent', team: 'support_shop', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Say where you last had it.' },
  { code: 'shop_wrong_bag', groupCode: 'shop_items', label: 'Wrong bag or mixed with another order', priority: 'high', team: 'support_shop', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Tell us the other order number if you know it.' },
  { code: 'shop_item_damaged', groupCode: 'shop_items', label: 'Item damaged or stained', priority: 'high', team: 'support_shop', needsOrder: true, needsItems: false, minPhotos: 1, windowKind: null, audience: 'shop', hint: 'Add a photo of the damage. Say if it was there at collection.' },
  { code: 'shop_item_found', groupCode: 'shop_items', label: 'Something found in a pocket or bag', priority: 'normal', team: 'support_shop', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Say what it is and where it is kept now.' },
  { code: 'shop_unsafe_item', groupCode: 'shop_items', label: "Item can't be cleaned or is unsafe", priority: 'high', team: 'support_shop', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: "Needles, mould, heavy soiling or a fabric we can't clean." },
  { code: 'shop_supplies', groupCode: 'shop_items', label: 'Out of bags, tags or labels', priority: 'normal', team: 'operations', needsOrder: false, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Say what you need and how many.' },
  { code: 'shop_printing', groupCode: 'shop_items', label: 'Tag, label or printer problem', priority: 'normal', team: 'tech', needsOrder: false, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Say which printer you use. A photo helps.' },
  { code: 'shop_cash_problem', groupCode: 'shop_money', label: 'Cash problem (short, refused, no change)', priority: 'high', team: 'finance', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Say how much was due and how much you got.' },
  { code: 'shop_payment_failed', groupCode: 'shop_money', label: 'Card payment failed or unpaid order', priority: 'high', team: 'finance', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Tell us what the app or the customer showed you.' },
  { code: 'shop_bill_dispute', groupCode: 'shop_money', label: 'Customer says the bill is wrong', priority: 'normal', team: 'finance', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Tell us which line the customer does not agree with.' },
  { code: 'shop_invoice_wrong', groupCode: 'shop_money', label: 'Invoice sent with a mistake', priority: 'high', team: 'finance', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Tell us what is wrong and what it should be.' },
  { code: 'shop_parking_fine', groupCode: 'shop_money', label: 'Parking or traffic fine on a job', priority: 'normal', team: 'finance', needsOrder: false, needsItems: false, minPhotos: 1, windowKind: null, audience: 'shop', hint: 'Add a photo of the fine. Say where you parked and why.' },
  { code: 'shop_payout', groupCode: 'shop_money', label: 'Payout or earnings problem', priority: 'normal', team: 'finance', needsOrder: false, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Tell us the dates and the amount you expected.' },
  { code: 'shop_order_stuck', groupCode: 'shop_app', label: 'Order stuck or wrong status', priority: 'high', team: 'tech', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Say what status it shows and what it should be.' },
  { code: 'shop_step_blocked', groupCode: 'shop_app', label: "App won't let me mark arrived, collected or delivered", priority: 'high', team: 'tech', needsOrder: true, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Say which step and what the app said. A screenshot helps.' },
  { code: 'shop_no_jobs', groupCode: 'shop_app', label: 'Not getting orders or notifications', priority: 'high', team: 'tech', needsOrder: false, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Say when it stopped. Check that notifications are on for the app.' },
  { code: 'shop_tracking_problem', groupCode: 'shop_app', label: 'Map or live location not working', priority: 'normal', team: 'tech', needsOrder: false, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Say what the map shows. A screenshot helps.' },
  { code: 'shop_team_access', groupCode: 'shop_app', label: 'Team, driver or permission problem', priority: 'normal', team: 'operations', needsOrder: false, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: "Say which person and what they can't do." },
  { code: 'shop_details_change', groupCode: 'shop_app', label: 'Change shop details, hours or documents', priority: 'normal', team: 'operations', needsOrder: false, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Tell us what to change and the new value.' },
  { code: 'shop_staff_problem', groupCode: 'shop_app', label: 'Problem with my shop (pay, hours, treatment)', priority: 'high', team: 'supervisor', needsOrder: false, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Only support sees this. Your shop does not.' },
  { code: 'shop_app_bug', groupCode: 'shop_app', label: 'App bug', priority: 'low', team: 'tech', needsOrder: false, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Say what you tapped. A screenshot helps.' },
  { code: 'shop_suggestion', groupCode: 'shop_app', label: 'Suggestion', priority: 'low', team: 'support', needsOrder: false, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop' },
  { code: 'shop_other', groupCode: 'shop', label: 'Something else', priority: 'normal', team: 'support', needsOrder: false, needsItems: false, minPhotos: 0, windowKind: null, audience: 'shop', hint: 'Tell us what happened. You can add photos.' },
]);

/**
 * Ready-made replies for staff, put in the reply box to read and change before sending.
 * {name} and {order} are filled in by the panel. raisedBy: whose tickets it fits; no
 * `groups`: any problem.
 */
const REPLY_TEMPLATES = Object.freeze([
  { key: 'looking', channel: 'customer', label: "We're looking into it", body: "Hi {name}, thanks for telling us and sorry about this. I'm looking into it now and will message you here as soon as I know more." },
  { key: 'checking_shop', channel: 'customer', groups: ['items', 'delivery'], label: 'Checking with the shop', body: "Hi {name}, sorry about this. I've asked the shop to check order {order} and will update you here as soon as they answer." },
  { key: 'need_photo', channel: 'customer', groups: ['items'], label: 'Ask for a photo', body: 'Hi {name}, could you send a clear photo of the problem and of the care label? It helps the shop check it quickly.', waitForCustomer: true },
  { key: 'need_details', channel: 'customer', label: 'Ask for more details', body: 'Hi {name}, could you tell us a bit more so we can fix this? What happened, and when did you notice it?', waitForCustomer: true },
  { key: 'driver_checked', channel: 'customer', groups: ['delivery'], label: 'Sorry about the driver', body: "Hi {name}, sorry your slot was missed on order {order}. I'm checking with the shop and will confirm a new time here." },
  { key: 'bill_check', channel: 'customer', groups: ['payment'], label: 'Checking the bill', body: "Hi {name}, thanks for letting us know. I'm checking the bill and the payment for order {order} line by line and will come back to you here." },
  { key: 'ask_items', channel: 'shop', raisedBy: 'customer', groups: ['items'], label: 'Please check the items', body: 'The customer reported a problem with the items shown above on order {order}. Please check your intake photos and the shelf, then tell us what you found. Add a photo if you can.', askShop: true },
  { key: 'ask_delivery', channel: 'shop', raisedBy: 'customer', groups: ['delivery'], label: 'What happened on the visit?', body: 'The customer reported a problem with the collection or delivery of order {order}. Please ask the driver what happened and tell us the times.', askShop: true },
  { key: 'staff_looking', channel: 'shop', raisedBy: 'shop', label: "We're looking into it", body: "Hi {name}, thanks for telling us. I'm looking into it now and will message you here." },
  { key: 'staff_go_on', channel: 'shop', raisedBy: 'shop', groups: ['shop_visit', 'shop_items'], label: 'Carry on with other jobs', body: "Hi {name}, leave this order for now and carry on with your next job. I'll sort it out with the customer and tell you here." },
  { key: 'staff_details', channel: 'shop', raisedBy: 'shop', label: 'Ask for more details', body: 'Hi {name}, could you tell us a bit more? A photo or a screenshot helps.' },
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
  REPLY_TEMPLATES,
  isOrderOptional,
  SAFETY_CODES,
  STAFF_ROLES,
  STAFF_ROLE_LABELS,
  staffRoleMayReport,
  PRIVATE_STAFF_CODES,
  PLATFORM_ONLY_CODES,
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
