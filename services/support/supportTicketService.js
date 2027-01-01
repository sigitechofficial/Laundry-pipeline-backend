'use strict';

/**
 * Support tickets (phase 1): customers, shops and admins open tickets and talk on them.
 *
 * One ticket has three conversations, kept apart by `channel`:
 *   customer  customer ↔ support (customer app, website, email notice)
 *   shop      the order's shop ↔ support (shop app)
 *   internal  staff notes (admin panel only)
 * The customer never sees shop/internal messages; the shop never sees internal messages
 * or the customer's contact details. Every change is written to support_ticket_events.
 */

const { Op, literal } = require('sequelize');
const models = require('../../models');
const runtimeSettings = require('../Admin/runtimeSettingsService');
const { ValidationError, NotFoundError, ForbiddenError, ConflictError } = require('../../middlewares/universalErrorHandler');
const catalog = require('./supportCatalog');
const files = require('./supportFiles');
const orderTiming = require('./supportOrderTiming');
const orderDetails = require('./supportOrderDetails');
const progress = require('./supportProgress');
const { resolveBookingOperationalTimeZone } = require('../../utils/countryTimeZone');
const { isUserBlocked } = require('../../utils/accountBlocked');

const {
  supportTicket,
  supportTicketCategory,
  supportTicketMessage,
  supportTicketAttachment,
  supportTicketEvent,
  booking,
  users,
} = models;

const { STATUS, OPEN_STATUSES, CHANNEL } = catalog;
const DESCRIPTION_MIN = 20;
const DESCRIPTION_MAX = 4000;
const MESSAGE_MAX = 4000;

// ─── small helpers ──────────────────────────────────────────────────────────

const fullName = (u) => [u?.firstName, u?.lastName].filter(Boolean).join(' ').trim();
const clean = (s, max) => String(s ?? '').replace(/\r\n/g, '\n').trim().slice(0, max);
const toId = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

function maskEmail(email) {
  const [u, d] = String(email || '').split('@');
  if (!u || !d) return '';
  return `${u.slice(0, 2)}${'•'.repeat(Math.max(1, u.length - 2))}@${d}`;
}

async function settings() {
  const [
    enabled,
    guestEnabled,
    missingH,
    damageH,
    billingD,
    reopenDays,
    shopReplyHours,
    maxPhotos,
    pUrgent,
    pHigh,
    pNormal,
    pLow,
  ] = await Promise.all([
    runtimeSettings.getBoolean('supportTicketsEnabled'),
    runtimeSettings.getBoolean('supportWebsiteGuestEnabled'),
    runtimeSettings.getInteger('supportWindowMissingHours'),
    runtimeSettings.getInteger('supportWindowDamageHours'),
    runtimeSettings.getInteger('supportWindowBillingDays'),
    runtimeSettings.getInteger('supportReopenDays'),
    runtimeSettings.getInteger('supportShopReplyHours'),
    runtimeSettings.getInteger('supportMaxPhotos'),
    runtimeSettings.getInteger('supportPromiseUrgentHours'),
    runtimeSettings.getInteger('supportPromiseHighHours'),
    runtimeSettings.getInteger('supportPromiseNormalHours'),
    runtimeSettings.getInteger('supportPromiseLowHours'),
  ]);
  return {
    enabled,
    guestEnabled,
    windowHours: { missing: missingH, damage: damageH, billing: billingD * 24 },
    reopenDays,
    shopReplyHours,
    maxPhotos,
    promiseHours: { urgent: pUrgent, high: pHigh, normal: pNormal, low: pLow },
  };
}

function promiseFor(cfg, priority) {
  return catalog.promiseText(cfg.promiseHours[priority] || cfg.promiseHours.normal);
}

async function logEvent(ticketId, action, actor = {}, extra = {}, transaction) {
  return supportTicketEvent.create(
    {
      ticketId,
      action,
      actorType: actor.type || null,
      actorId: actor.id || null,
      actorName: actor.name ? clean(actor.name, 120) : null,
      fromValue: extra.from != null ? clean(extra.from, 120) : null,
      toValue: extra.to != null ? clean(extra.to, 120) : null,
      note: extra.note ? clean(extra.note, 1000) : null,
    },
    { transaction }
  );
}

/** When the order was delivered (for report windows). Falls back to the delivery slot date. */
function deliveredAtOf(b) {
  return b?.deliveryCompletedAt || b?.deliveryDate || b?.updatedAt || null;
}

/** Report window check: returns { late, reason } — late tickets are still created (manual review). */
function windowCheck(category, bookingRow, cfg, now = new Date()) {
  if (!category?.windowKind || !bookingRow) return { late: false, reason: null };
  const kind = category.windowKind;
  const hours = cfg.windowHours[kind];
  if (!hours) return { late: false, reason: null };
  const from = kind === catalog.WINDOW.BILLING ? bookingRow.createdAt : deliveredAtOf(bookingRow);
  if (!from) return { late: false, reason: null };
  const ageH = (now.getTime() - new Date(from).getTime()) / 3600000;
  if (ageH <= hours) return { late: false, reason: null };
  const span = hours % 24 === 0 ? `${hours / 24} days` : `${hours} hours`;
  const after = kind === catalog.WINDOW.BILLING ? 'the order' : 'delivery';
  return { late: true, reason: `Reported after the ${span} window from ${after}` };
}

// ─── orders and invoice lines ───────────────────────────────────────────────

const BOOKING_ATTRS = [
  'id',
  'orderTrackId',
  'customerId',
  'bookingStatusId',
  'laundryShopId',
  'zoneId',
  'deliveryCompletedAt',
  'driverId',
  'deliveryDriverId',
  'pickupCompletedByUserId',
  'deliveryCompletedByUserId',
  'deliveryDate',
  'collectionDate',
  'createdAt',
  'updatedAt',
];

async function shopNameFor(laundryShopId) {
  if (!laundryShopId) return null;
  const biz = await models.bussinessInformation.findOne({
    where: { shopAddressId: laundryShopId },
    attributes: ['shopName'],
  });
  return biz?.shopName || null;
}

/** Shop name from the owner's user id (shop tickets that are not about an order). */
async function shopNameForOwner(shopUserId) {
  if (!shopUserId) return null;
  const biz = await models.bussinessInformation.findOne({ where: { agentId: shopUserId }, attributes: ['shopName'] });
  return biz?.shopName || null;
}

async function shopOwnerFor(laundryShopId) {
  if (!laundryShopId) return null;
  const shop = await models.addressDb.findByPk(laundryShopId, { attributes: ['id', 'userId'] });
  return shop?.userId || null;
}

/** The customer's own order, or "Order not found" (never says it exists for someone else). */
async function ownBooking(customerId, bookingId) {
  const id = toId(bookingId);
  if (!id) throw new NotFoundError('Order not found');
  const row = await booking.findOne({ where: { id, customerId }, attributes: BOOKING_ATTRS });
  if (!row) throw new NotFoundError('Order not found');
  return row;
}

/** Invoice lines the customer can tick ("Shirt · Wash & iron · 2"). */
async function orderLines(bookingId) {
  const [rows] = await models.sequelize.query(
    `SELECT css.id, css.items AS qty, sc.name AS itemName, c.name AS categoryName, s.name AS serviceName
       FROM customerSelectedServices css
       LEFT JOIN subCategories sc ON sc.id = css.subCategoryId
       LEFT JOIN categories c ON c.id = css.categoryId
       LEFT JOIN services s ON s.id = css.serviceId
      WHERE css.bookingId = :bookingId AND css.status = 1
      ORDER BY css.id`,
    { replacements: { bookingId } }
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.itemName || r.categoryName || r.serviceName || 'Item',
    service: r.serviceName || null,
    category: r.categoryName || null,
    qty: Number(r.qty) || 1,
  }));
}

/** Orders a customer can report on: newest first, last `days` days unless `all`. */
async function reportableOrders(customerId, { days = 60, all = false, limit = 30 } = {}) {
  const where = { customerId };
  if (!all) where.createdAt = { [Op.gte]: new Date(Date.now() - days * 86400000) };
  const rows = await booking.findAll({
    where,
    attributes: BOOKING_ATTRS,
    order: [['id', 'DESC']],
    limit: Math.min(Number(limit) || 30, 100),
  });
  const statusRows = await models.sequelize.query('SELECT id, title FROM bookingStatuses', { type: models.sequelize.QueryTypes.SELECT });
  const statusTitle = new Map(statusRows.map((s) => [s.id, s.title]));
  const out = [];
  for (const b of rows) {
    out.push({
      bookingId: b.id,
      orderTrackId: b.orderTrackId,
      status: statusTitle.get(b.bookingStatusId) || null,
      stage: catalog.orderStageOf(b.bookingStatusId),
      collectionDate: b.collectionDate,
      deliveredAt: catalog.orderStageOf(b.bookingStatusId) === 'delivered' ? deliveredAtOf(b) : null,
      createdAt: b.createdAt,
      shopName: await shopNameFor(b.laundryShopId),
    });
  }
  return out;
}

// ─── categories ─────────────────────────────────────────────────────────────

function categoryJson(c, stage = null) {
  return {
    id: c.id,
    code: c.code,
    group: c.groupCode,
    groupLabel: catalog.GROUP_LABELS[c.groupCode] || c.groupCode,
    label: c.label,
    shortLabel: catalog.ADMIN_SHORT_LABELS[c.code] || null,
    hint: c.hint,
    priority: c.priority,
    needsOrder: Boolean(c.needsOrder),
    // The order may be chosen but is not required ("Other").
    orderOptional: !c.needsOrder && catalog.isOrderOptional(c),
    needsItems: Boolean(c.needsItems),
    minPhotos: Number(c.minPhotos) || 0,
    available: stage ? catalog.isAnyOrderCategory(c) || !c.needsOrder || catalog.groupAllowedForStage(c.groupCode, stage) : true,
  };
}

/**
 * Which types to offer. With an order: the types its stage allows, plus the catch-all
 * "Other" types (any stage). Without one: everything. Pure, so it is unit tested.
 */
function filterCategoriesForStage(list, bookingStage) {
  if (!bookingStage) return list;
  return list.filter((c) => (c.needsOrder && c.available) || c.orderOptional);
}

/** Problem types for a reporter. With an order, types its stage does not allow are left out. */
async function listCategories({ audience = 'customer', bookingStage = null, includeInactive = false } = {}) {
  const where = { audience };
  if (!includeInactive) where.active = true;
  const rows = await supportTicketCategory.findAll({ where, order: [['sortOrder', 'ASC'], ['id', 'ASC']] });
  return filterCategoriesForStage(rows.map((c) => categoryJson(c, bookingStage)), bookingStage);
}

/** Staff problem types this shop person may report (owner | manager | driver). */
async function listStaffCategories(role) {
  const all = await listCategories({ audience: 'shop' });
  return all.filter((c) => catalog.staffRoleMayReport(c.code, role));
}

async function categoryByCode(code, audience) {
  const c = await supportTicketCategory.findOne({ where: { code: String(code || ''), audience, active: true } });
  if (!c) throw new ValidationError('Please choose what the problem is.');
  return c;
}

// ─── views ──────────────────────────────────────────────────────────────────

function attachmentJson(a) {
  return {
    id: a.id,
    messageId: a.messageId,
    channel: a.channel,
    uploadedBy: a.uploadedByType,
    url: files.signedPath(a.id),
    name: a.originalName || null,
    createdAt: a.createdAt,
  };
}

function messageJson(m, attachments = [], viewer = null) {
  return {
    ...(viewer ? { mine: m.senderType === 'shop' && Number(m.senderId) === Number(viewer.id) } : {}),
    id: m.id,
    channel: m.channel,
    from: m.senderType,
    senderName: m.senderType === 'admin' ? m.senderName || 'Support team' : m.senderName || null,
    body: m.body,
    isAuto: Boolean(m.isAuto),
    createdAt: m.createdAt,
    attachments: attachments.filter((a) => a.messageId === m.id).map(attachmentJson),
  };
}

function summaryJson(t, audience, viewer = null, cfg = null) {
  const base = {
    id: t.id,
    ticketNumber: t.ticketNumber,
    subject: t.subject,
    category: t.categoryCode,
    status: t.status,
    statusLabel:
      audience === 'customer' ? catalog.CUSTOMER_STATUS_LABELS[t.status] : catalog.STATUS_LABELS[t.status],
    priority: t.priority,
    orderTrackId: t.orderTrackId,
    bookingId: t.bookingId,
    lastMessageAt: t.lastMessageAt || t.createdAt,
    createdAt: t.createdAt,
    resolvedAt: t.resolvedAt,
  };
  if (audience === 'customer') base.unread = t.customerUnread;
  if (audience === 'shop') {
    base.unread = staffUnread(t, viewer);
    base.raisedBy = t.raisedBy;
    base.mine = isRaiser(t, viewer);
    base.raisedByName = t.raisedByName || null;
    base.raisedByRole = t.raisedByRole || null;
    base.replyBy = t.shopAskedAt && !t.shopAnsweredAt ? t.shopReplyBy || null : null;
  }
  if (cfg) {
    base.progress = progress.progressFor(t, audience, { promise: promiseFor(cfg, t.priority), reopenUntil: reopenUntilOf(t, cfg) });
  }
  return base;
}

/** Until when a reply still reopens a solved ticket. */
function reopenUntilOf(t, cfg) {
  return t.status === STATUS.RESOLVED && t.resolvedAt ? new Date(new Date(t.resolvedAt).getTime() + cfg.reopenDays * 86400000) : null;
}

/** What the person who raised the ticket can still tell us about the result. */
function feedbackJson(t, cfg, isTheirs) {
  const until = reopenUntilOf(t, cfg);
  const open = OPEN_STATUSES.includes(t.status);
  return {
    // "It's sorted": while it is open, or solved and not answered yet.
    canConfirm: isTheirs && (open || (t.status === STATUS.RESOLVED && !t.confirmedAt)),
    canReopen: isTheirs && t.status === STATUS.RESOLVED && !(until && until < new Date()),
    canRate: isTheirs && !open && t.rating == null,
    confirmedAt: t.confirmedAt || null,
    rating: t.rating ?? null,
    ratingComment: t.ratingComment || null,
  };
}

async function threadFor(ticketId, channels, viewer = null) {
  const [msgs, atts] = await Promise.all([
    supportTicketMessage.findAll({ where: { ticketId, channel: { [Op.in]: channels } }, order: [['id', 'ASC']] }),
    supportTicketAttachment.findAll({ where: { ticketId, channel: { [Op.in]: channels } }, order: [['id', 'ASC']] }),
  ]);
  return { messages: msgs.map((m) => messageJson(m, atts, viewer)), attachments: atts.map(attachmentJson) };
}

// ─── notifications (never block the request) ────────────────────────────────

function safe(promise, label) {
  Promise.resolve(promise).catch((err) => console.warn(`[support] ${label} failed:`, err?.message || err));
}

function pushTo(userId, title, body, data) {
  if (!userId) return;
  const { sendNotification } = require('../../utils/notification');
  safe(sendNotification(userId, title, body, { type: 'support_ticket', ...data }), `push to ${userId}`);
}

function emailCustomer(ticket, customer, kind, extra = {}) {
  const email = customer?.email || ticket.guestEmail;
  if (!email) return;
  const { enqueueEmail } = require('../email/emailOutbox');
  safe(
    enqueueEmail('supportTicket', {
      email,
      userName: customer?.firstName || 'there',
      kind,
      ticketNumber: ticket.ticketNumber,
      subject: ticket.subject,
      orderNumber: ticket.orderTrackId || '',
      ...extra,
    }),
    'email'
  );
}

function alertAdmins(ticket, title, body) {
  const { sendAdminAlert } = require('../Admin/adminAlertService');
  safe(
    sendAdminAlert({
      alertType: 'support_ticket',
      title,
      body,
      data: { type: 'support_ticket', ticketId: String(ticket.id), ticketNumber: ticket.ticketNumber },
      zoneId: ticket.zoneId || null,
      adminId: ticket.assignedAdminId || null,
    }),
    'admin alert'
  );
}

// ─── attachments ────────────────────────────────────────────────────────────

async function saveAttachments(ticketId, messageId, channel, uploader, uploaded, transaction) {
  const rows = [];
  for (const f of uploaded || []) {
    rows.push(
      await supportTicketAttachment.create(
        {
          ticketId,
          messageId,
          channel,
          uploadedByType: uploader.type,
          uploadedById: uploader.id || null,
          storedName: f.filename,
          originalName: clean(f.originalname, 160) || null,
          mimeType: clean(f.mimetype, 60) || null,
          sizeBytes: Number(f.size) || null,
        },
        { transaction }
      )
    );
  }
  return rows;
}

function checkPhotoCount(uploaded, cfg, min = 0) {
  const n = (uploaded || []).length;
  if (n > cfg.maxPhotos) throw new ValidationError(`You can add up to ${cfg.maxPhotos} photos.`);
  if (n < min) throw new ValidationError(min === 1 ? 'Please add at least one photo.' : `Please add at least ${min} photos.`);
}

// ─── create ─────────────────────────────────────────────────────────────────

function pickItems(category, requested, lines) {
  if (!category.needsItems) return null;
  const byId = new Map(lines.map((l) => [l.id, l]));
  const picked = [];
  for (const r of Array.isArray(requested) ? requested : []) {
    const line = byId.get(Number(r?.id));
    if (!line) continue;
    const qty = Math.max(1, Math.min(line.qty, Number(r?.qty) || 1));
    picked.push({ id: line.id, name: line.name, service: line.service, qty });
  }
  if (!picked.length) throw new ValidationError('Please tick the item(s) with the problem.');
  return picked;
}

/**
 * Customer opens a ticket (app, website signed in, or website guest after OTP).
 * Same order + same problem still open → the message is added to that ticket instead.
 */
async function createCustomerTicket({
  customerId,
  source = 'app',
  categoryCode,
  bookingId = null,
  description,
  items = [],
  contactPreference = 'app',
  contactTime = null,
  appVersion = null,
  deviceInfo = null,
  guestEmail = null,
  uploaded = [],
}) {
  const cfg = await settings();
  if (!cfg.enabled) throw new ForbiddenError('Support tickets are not available right now. Please call or email us.');
  if (!catalog.SOURCES.includes(source)) throw new ValidationError('Unknown source');

  const customer = await users.findByPk(customerId, { attributes: ['id', 'firstName', 'lastName', 'email'] });
  if (!customer) throw new NotFoundError('Customer not found');

  const category = await categoryByCode(categoryCode, 'customer');
  const text = clean(description, DESCRIPTION_MAX);
  if (text.length < DESCRIPTION_MIN) {
    throw new ValidationError(`Please describe the problem in at least ${DESCRIPTION_MIN} characters.`);
  }
  checkPhotoCount(uploaded, cfg, Number(category.minPhotos) || 0);

  let b = null;
  if (category.needsOrder || bookingId) {
    if (!bookingId) throw new ValidationError('Please choose the order.');
    b = await ownBooking(customerId, bookingId);
    const stage = catalog.orderStageOf(b.bookingStatusId);
    if (category.needsOrder && !catalog.groupAllowedForStage(category.groupCode, stage)) {
      throw new ValidationError(
        stage === catalog.ORDER_STAGE.CANCELLED
          ? 'For a cancelled order you can only report a payment or fee problem.'
          : 'Item problems can be reported once the order has been delivered.'
      );
    }
  }
  const lines = b && category.needsItems ? await orderLines(b.id) : [];
  const pickedItems = pickItems(category, items, lines);

  // Duplicate: the same open problem on the same order → add to it ("Other" never merges).
  if (b && !catalog.isAnyOrderCategory(category)) {
    const open = await supportTicket.findOne({
      where: { customerId, bookingId: b.id, categoryCode: category.code, status: { [Op.in]: OPEN_STATUSES } },
      order: [['id', 'DESC']],
    });
    if (open) {
      // Keep what the customer just told us: newly ticked items (higher qty wins) and how to reply.
      const patch = {};
      if (pickedItems) {
        const merged = new Map((open.items || []).map((i) => [i.id, { ...i }]));
        for (const i of pickedItems) merged.set(i.id, { ...i, qty: Math.max(i.qty, merged.get(i.id)?.qty || 0) });
        patch.items = [...merged.values()];
      }
      if (catalog.CONTACT_PREFERENCES.includes(contactPreference)) {
        patch.contactPreference = contactPreference;
        patch.contactTime = contactPreference === 'phone' ? clean(contactTime, 80) || null : null;
      }
      if (Object.keys(patch).length) await open.update(patch);
      await addCustomerMessage({ ticket: open, customer, body: text, uploaded, cfg });
      return { ticket: await getCustomerTicket(customerId, open.id), duplicate: true, promise: promiseFor(cfg, open.priority) };
    }
  }

  const { late, reason } = windowCheck(category, b, cfg);
  const pref = catalog.CONTACT_PREFERENCES.includes(contactPreference) ? contactPreference : 'app';
  const now = new Date();
  const actor = { type: 'customer', id: customer.id, name: fullName(customer) };

  const ticket = await models.sequelize.transaction(async (transaction) => {
    const t = await supportTicket.create(
      {
        raisedBy: 'customer',
        source,
        customerId,
        bookingId: b?.id || null,
        orderTrackId: b?.orderTrackId || null,
        laundryShopId: b?.laundryShopId || null,
        shopUserId: b ? await shopOwnerFor(b.laundryShopId) : null,
        zoneId: b?.zoneId || null,
        categoryId: category.id,
        categoryCode: category.code,
        subject: catalog.subjectFor(category),
        description: text,
        items: pickedItems,
        priority: category.priority,
        status: STATUS.NEW,
        manualReview: late,
        manualReviewReason: reason,
        contactPreference: pref,
        contactTime: pref === 'phone' ? clean(contactTime, 80) || null : null,
        guestEmail: guestEmail ? clean(guestEmail, 160) : null,
        appVersion: clean(appVersion, 40) || null,
        deviceInfo: clean(deviceInfo, 160) || null,
        lastMessageAt: now,
        awaitingReplySince: now,
        adminUnread: 1,
      },
      { transaction }
    );
    t.ticketNumber = catalog.ticketNumberFor(t.id);
    await t.save({ transaction });
    const first = await supportTicketMessage.create(
      { ticketId: t.id, channel: CHANNEL.CUSTOMER, senderType: 'customer', senderId: customer.id, senderName: fullName(customer), body: text },
      { transaction }
    );
    await saveAttachments(t.id, first.id, CHANNEL.CUSTOMER, { type: 'customer', id: customer.id }, uploaded, transaction);
    await supportTicketMessage.create(
      {
        ticketId: t.id,
        channel: CHANNEL.CUSTOMER,
        senderType: 'system',
        senderName: 'Just Dry Cleans',
        isAuto: true,
        body: `Thanks, we've got your request. Your ticket number is ${t.ticketNumber}. We'll reply within ${promiseFor(cfg, t.priority)}.`,
      },
      { transaction }
    );
    await logEvent(t.id, 'created', actor, { to: t.status, note: `${catalog.SOURCE_LABELS[source]} · ${category.label}` }, transaction);
    if (late) await logEvent(t.id, 'manual_review', { type: 'system' }, { note: reason }, transaction);
    return t;
  });

  emailCustomer(ticket, customer, 'created', { promise: promiseFor(cfg, ticket.priority) });
  alertAdmins(ticket, `New ticket ${ticket.ticketNumber}`, `${category.label}${ticket.orderTrackId ? ` · Order ${ticket.orderTrackId}` : ''}`);
  return { ticket: await getCustomerTicket(customerId, ticket.id), duplicate: false, promise: promiseFor(cfg, ticket.priority) };
}

// ─── shop people (owner, manager, driver) ───────────────────────────────────
// A viewer is { id, role, shopUserId, firstName, lastName }: the signed-in person and the shop
// (owner id) they act for.

function isRaiser(t, viewer) {
  return Boolean(viewer) && t.raisedBy === 'shop' && t.raisedByUserId != null && Number(t.raisedByUserId) === Number(viewer.id);
}

/**
 * Unread belongs to whoever is waiting for the answer: the person who wrote the ticket. Only
 * tickets without one (support's questions to the shop) are shared by the owner and managers.
 */
function staffUnread(t, viewer) {
  if (viewer && t.raisedBy === 'shop' && t.raisedByUserId != null && !isRaiser(t, viewer)) return 0;
  return Number(t.shopUnread) || 0;
}

/** Whose phone an answer on the shop channel goes to. */
function shopRecipientId(t) {
  return (t.raisedBy === 'shop' && t.raisedByUserId) || t.shopUserId;
}

/** The name support sees on a message: the shop for its owner, the person for their staff. */
function staffSenderName(viewer, shopName) {
  const name = fullName(viewer);
  if (viewer.role === catalog.STAFF_ROLES.OWNER) return clean(shopName || name || 'Shop', 120);
  const role = catalog.STAFF_ROLE_LABELS[viewer.role] || 'Staff';
  return clean(`${name || role} (${[name ? role.toLowerCase() : null, shopName].filter(Boolean).join(', ') || 'shop staff'})`, 120);
}

/** A driver may report an order they collect or deliver, or did (the same as their order history). */
function driverOnOrder(b, userId) {
  return [b.driverId, b.deliveryDriverId, b.pickupCompletedByUserId, b.deliveryCompletedByUserId].some(
    (id) => id != null && Number(id) === Number(userId)
  );
}

/** A second tap, or a resend after a lost answer on a weak signal, within this long is the same report. */
const SAME_REPORT_MS = 10 * 60 * 1000;

/** Someone in the shop opens a ticket to support (shop app). */
async function createShopTicket({ viewer, categoryCode, bookingId = null, description, appVersion = null, deviceInfo = null, uploaded = [] }) {
  const { shopUserId } = viewer;
  const cfg = await settings();
  if (!cfg.enabled) throw new ForbiddenError('Support tickets are not available right now.');
  const category = await categoryByCode(categoryCode, 'shop');
  if (!catalog.staffRoleMayReport(category.code, viewer.role)) throw new ValidationError('Please choose what the problem is.');
  const text = clean(description, DESCRIPTION_MAX);
  if (text.length < DESCRIPTION_MIN) {
    throw new ValidationError(`Please describe the issue in at least ${DESCRIPTION_MIN} characters.`);
  }
  checkPhotoCount(uploaded, cfg, Number(category.minPhotos) || 0);

  let b = null;
  if (category.needsOrder || bookingId) {
    if (!bookingId) throw new ValidationError('Please choose the order.');
    const id = toId(bookingId);
    b = id ? await booking.findByPk(id, { attributes: BOOKING_ATTRS }) : null;
    if (!b || Number(await shopOwnerFor(b.laundryShopId)) !== Number(shopUserId)) throw new NotFoundError('Order not found');
    if (viewer.role === catalog.STAFF_ROLES.DRIVER && !driverOnOrder(b, viewer.id)) throw new NotFoundError('Order not found');
  }
  const same = await supportTicket.findOne({
    where: {
      raisedBy: 'shop',
      raisedByUserId: viewer.id,
      categoryCode: category.code,
      bookingId: b?.id || null,
      description: text,
      createdAt: { [Op.gte]: new Date(Date.now() - SAME_REPORT_MS) },
    },
    order: [['id', 'DESC']],
  });
  if (same) {
    files.discard(uploaded);
    return getShopTicket(viewer, same.id);
  }

  const isPrivate = catalog.PRIVATE_STAFF_CODES.includes(category.code);
  const shopName = b ? await shopNameFor(b.laundryShopId) : await shopNameForOwner(shopUserId);
  const senderName = staffSenderName(viewer, shopName);
  const now = new Date();
  const actor = { type: 'shop', id: viewer.id, name: senderName };

  const ticket = await models.sequelize.transaction(async (transaction) => {
    const t = await supportTicket.create(
      {
        raisedBy: 'shop',
        raisedByUserId: viewer.id,
        raisedByName: clean(fullName(viewer), 120) || null,
        raisedByRole: viewer.role,
        source: 'shop_app',
        customerId: b?.customerId || null,
        bookingId: b?.id || null,
        orderTrackId: b?.orderTrackId || null,
        laundryShopId: b?.laundryShopId || null,
        shopUserId,
        zoneId: b?.zoneId || null,
        categoryId: category.id,
        categoryCode: category.code,
        subject: catalog.subjectFor(category),
        description: text,
        priority: category.priority,
        status: STATUS.NEW,
        appVersion: clean(appVersion, 40) || null,
        deviceInfo: clean(deviceInfo, 160) || null,
        lastMessageAt: now,
        awaitingReplySince: now,
        adminUnread: 1,
      },
      { transaction }
    );
    t.ticketNumber = catalog.ticketNumberFor(t.id);
    await t.save({ transaction });
    const first = await supportTicketMessage.create(
      { ticketId: t.id, channel: CHANNEL.SHOP, senderType: 'shop', senderId: actor.id, senderName, body: text },
      { transaction }
    );
    await saveAttachments(t.id, first.id, CHANNEL.SHOP, { type: 'shop', id: actor.id }, uploaded, transaction);
    await logEvent(t.id, 'created', actor, { to: t.status, note: `Shop app · ${category.label}` }, transaction);
    return t;
  });
  const who = viewer.role === catalog.STAFF_ROLES.OWNER ? 'Shop' : catalog.STAFF_ROLE_LABELS[viewer.role];
  alertAdmins(
    ticket,
    `${ticket.priority === 'urgent' ? 'Urgent: ' : ''}${who} ticket ${ticket.ticketNumber}`,
    [category.label, shopName, ticket.orderTrackId ? `Order ${ticket.orderTrackId}` : null].filter(Boolean).join(' · ')
  );
  // An accident, a theft or a threat: the shop owner hears about it at once as well.
  if (ticket.priority === 'urgent' && !isPrivate && Number(viewer.id) !== Number(shopUserId)) {
    pushTo(
      shopUserId,
      `${fullName(viewer) || who}: ${category.label}`,
      `${ticket.orderTrackId ? `Order ${ticket.orderTrackId} · ` : ''}${text}`.slice(0, 140),
      { ticketId: String(ticket.id), audience: 'shop' }
    );
  }
  return getShopTicket(viewer, ticket.id);
}

/** Admin opens a ticket for a customer who phoned or emailed (or for a shop). */
async function createAdminTicket({ admin, source = 'phone', customerId = null, bookingId = null, categoryCode, description, priority = null, notifyCustomer = true }) {
  if (!['phone', 'email', 'admin'].includes(source)) throw new ValidationError('Source must be phone, email or admin');
  const cid = toId(customerId);
  let b = null;
  if (bookingId) {
    b = await booking.findByPk(toId(bookingId), { attributes: BOOKING_ATTRS });
    if (!b) throw new NotFoundError('Order not found');
  }
  const customerIdFinal = cid || b?.customerId || null;
  if (!customerIdFinal) throw new ValidationError('Choose the customer or the order.');
  if (b && cid && Number(b.customerId) !== cid) throw new ValidationError('That order belongs to a different customer.');
  const customer = await users.findOne({ where: { id: customerIdFinal, userTypeId: 2 }, attributes: ['id', 'firstName', 'lastName', 'email'] });
  if (!customer) throw new NotFoundError('Customer not found');
  const category = await supportTicketCategory.findOne({ where: { code: String(categoryCode || ''), audience: 'customer' } });
  if (!category) throw new ValidationError('Choose the problem type.');
  const text = clean(description, DESCRIPTION_MAX);
  if (text.length < 5) throw new ValidationError('Write what the customer told you.');
  const prio = catalog.PRIORITIES.includes(priority) ? priority : category.priority;
  const cfg = await settings();
  const actor = { type: 'admin', id: admin.id, name: admin.name };
  const now = new Date();

  const ticket = await models.sequelize.transaction(async (transaction) => {
    const t = await supportTicket.create(
      {
        raisedBy: 'admin',
        source,
        customerId: customer.id,
        bookingId: b?.id || null,
        orderTrackId: b?.orderTrackId || null,
        laundryShopId: b?.laundryShopId || null,
        shopUserId: b ? await shopOwnerFor(b.laundryShopId) : null,
        zoneId: b?.zoneId || null,
        categoryId: category.id,
        categoryCode: category.code,
        subject: catalog.subjectFor(category),
        description: text,
        priority: prio,
        status: STATUS.ASSIGNED,
        assignedAdminId: admin.id,
        contactPreference: source === 'phone' ? 'phone' : 'email',
        lastMessageAt: now,
        awaitingReplySince: now,
      },
      { transaction }
    );
    t.ticketNumber = catalog.ticketNumberFor(t.id);
    await t.save({ transaction });
    await supportTicketMessage.create(
      { ticketId: t.id, channel: CHANNEL.INTERNAL, senderType: 'admin', senderId: admin.id, senderName: admin.name, body: `Logged from ${catalog.SOURCE_LABELS[source].toLowerCase()}: ${text}` },
      { transaction }
    );
    await logEvent(t.id, 'created', actor, { to: t.status, note: `${catalog.SOURCE_LABELS[source]} · ${category.label}` }, transaction);
    await logEvent(t.id, 'assigned', actor, { to: admin.name }, transaction);
    return t;
  });
  if (notifyCustomer) {
    emailCustomer(ticket, customer, 'created', { promise: promiseFor(cfg, ticket.priority) });
    pushTo(customer.id, `Ticket ${ticket.ticketNumber} opened`, `We've logged your ${catalog.isAnyOrderCategory(category) ? 'support' : category.label.toLowerCase()} request.`, { ticketId: String(ticket.id), audience: 'customer' });
  }
  return ticket;
}

// ─── customer side ──────────────────────────────────────────────────────────

/** `bookingId`: only the tickets about that order (the customer's order screen). */
async function listCustomerTickets(customerId, { status = 'all', page = 1, limit = 20, bookingId } = {}) {
  const where = { customerId, raisedBy: { [Op.ne]: 'shop' } };
  if (bookingId !== undefined) where.bookingId = toId(bookingId) || 0;
  if (status === 'open') where.status = { [Op.in]: [...OPEN_STATUSES] };
  if (status === 'closed') where.status = { [Op.in]: [STATUS.RESOLVED, STATUS.CLOSED] };
  const lim = Math.min(Math.max(Number(limit) || 20, 1), 50);
  const pg = Math.max(Number(page) || 1, 1);
  const { rows, count } = await supportTicket.findAndCountAll({
    where,
    order: [['lastMessageAt', 'DESC'], ['id', 'DESC']],
    limit: lim,
    offset: (pg - 1) * lim,
  });
  const unread = await supportTicket.sum('customerUnread', { where: { customerId, raisedBy: { [Op.ne]: 'shop' } } });
  const last = await orderDetails.lastCustomerMessages(rows.map((t) => t.id));
  const cfg = await settings();
  return {
    tickets: rows.map((t) => ({ ...summaryJson(t, 'customer', null, cfg), lastMessage: last.get(t.id) || null })),
    unread: Number(unread) || 0,
    pagination: { page: pg, limit: lim, total: count, totalPages: Math.max(1, Math.ceil(count / lim)) },
  };
}

async function customerTicketRow(customerId, ticketId) {
  const t = await supportTicket.findOne({ where: { id: toId(ticketId) || 0, customerId, raisedBy: { [Op.ne]: 'shop' } } });
  if (!t) throw new NotFoundError('Ticket not found');
  return t;
}

async function getCustomerTicket(customerId, ticketId, { markRead = true } = {}) {
  const t = await customerTicketRow(customerId, ticketId);
  if (markRead && t.customerUnread) await t.update({ customerUnread: 0 });
  const cfg = await settings();
  const [thread, order, compensation] = await Promise.all([
    threadFor(t.id, [CHANNEL.CUSTOMER]),
    orderDetails.customerOrderSummary(t.bookingId, customerId, shopNameFor),
    orderDetails.customerCompensation(t.id),
  ]);
  const reopenUntil = reopenUntilOf(t, cfg);
  return {
    ...summaryJson(t, 'customer', null, cfg),
    feedback: feedbackJson(t, cfg, true),
    description: t.description,
    items: t.items || [],
    contactPreference: t.contactPreference,
    contactTime: t.contactTime,
    promise: promiseFor(cfg, t.priority),
    firstRespondedAt: t.firstRespondedAt,
    closedAt: t.closedAt,
    order,
    compensation,
    canReply: t.status !== STATUS.CLOSED && !(reopenUntil && reopenUntil < new Date()),
    reopenUntil,
    resolutionNote: t.status === STATUS.RESOLVED || t.status === STATUS.CLOSED ? t.resolutionNote : null,
    messages: thread.messages,
  };
}

async function addCustomerMessage({ ticket, customer, body, uploaded = [], cfg }) {
  const text = clean(body, MESSAGE_MAX);
  if (!text && !(uploaded || []).length) throw new ValidationError('Write a message or add a photo.');
  checkPhotoCount(uploaded, cfg);
  let reopened = false;
  if (ticket.status === STATUS.CLOSED) throw new ConflictError('This ticket is closed. Please open a new one.');
  if (ticket.status === STATUS.RESOLVED) {
    const until = new Date(new Date(ticket.resolvedAt || ticket.updatedAt).getTime() + cfg.reopenDays * 86400000);
    if (until < new Date()) throw new ConflictError('This ticket was resolved more than ' + cfg.reopenDays + ' days ago. Please open a new one.');
    reopened = true;
  }
  const actor = { type: 'customer', id: customer.id, name: fullName(customer) };
  await models.sequelize.transaction(async (transaction) => {
    const m = await supportTicketMessage.create(
      { ticketId: ticket.id, channel: CHANNEL.CUSTOMER, senderType: 'customer', senderId: customer.id, senderName: fullName(customer), body: text },
      { transaction }
    );
    await saveAttachments(ticket.id, m.id, CHANNEL.CUSTOMER, { type: 'customer', id: customer.id }, uploaded, transaction);
    const patch = { lastMessageAt: new Date(), adminUnread: literal('adminUnread + 1'), awaitingReplySince: ticket.awaitingReplySince || new Date() };
    if (reopened) {
      patch.confirmedAt = null;
      patch.status = STATUS.IN_PROGRESS;
      patch.resolvedAt = null;
      await logEvent(ticket.id, 'reopened', actor, { from: STATUS.RESOLVED, to: STATUS.IN_PROGRESS }, transaction);
    } else if (ticket.status === STATUS.WAITING_CUSTOMER) {
      patch.status = STATUS.IN_PROGRESS;
      await logEvent(ticket.id, 'status', actor, { from: ticket.status, to: STATUS.IN_PROGRESS, note: 'Customer replied' }, transaction);
    }
    await supportTicket.update(patch, { where: { id: ticket.id }, transaction });
    await logEvent(ticket.id, 'message', actor, { to: CHANNEL.CUSTOMER, note: (uploaded || []).length ? `${uploaded.length} photo(s)` : null }, transaction);
  });
  alertAdmins(ticket, `${reopened ? 'Reopened' : 'Reply on'} ${ticket.ticketNumber}`, text.slice(0, 120) || 'Photo added');
}

async function customerReply(customerId, ticketId, { body, uploaded = [] }) {
  const t = await customerTicketRow(customerId, ticketId);
  const customer = await users.findByPk(customerId, { attributes: ['id', 'firstName', 'lastName', 'email'] });
  const cfg = await settings();
  await addCustomerMessage({ ticket: t, customer, body, uploaded, cfg });
  return getCustomerTicket(customerId, t.id);
}

// ─── shop side ──────────────────────────────────────────────────────────────

/**
 * Tickets a shop person sees.
 * Driver: only what they wrote themselves. Owner and manager: everything their shop wrote, plus
 * customer tickets an admin has asked the shop about, but not a colleague's private ticket.
 */
function shopWhere(viewer) {
  if (viewer.role === catalog.STAFF_ROLES.DRIVER) {
    return { shopUserId: viewer.shopUserId, raisedBy: 'shop', raisedByUserId: viewer.id };
  }
  return {
    shopUserId: viewer.shopUserId,
    [Op.or]: [
      { raisedBy: 'shop', categoryCode: { [Op.notIn]: [...catalog.PRIVATE_STAFF_CODES] } },
      { raisedBy: 'shop', raisedByUserId: viewer.id },
      { raisedBy: { [Op.ne]: 'shop' }, shopAskedAt: { [Op.ne]: null } },
    ],
  };
}

/** Of those, the ones whose unread messages are this person's to read. */
function shopUnreadWhere(viewer) {
  return { [Op.and]: [shopWhere(viewer), { [Op.or]: [{ raisedBy: { [Op.ne]: 'shop' } }, { raisedByUserId: null }, { raisedByUserId: viewer.id }] }] };
}

async function listShopTickets(viewer, { status = 'all', page = 1, limit = 20, bookingId } = {}) {
  const where = shopWhere(viewer);
  if (status === 'open') where.status = { [Op.in]: [...OPEN_STATUSES] };
  if (status === 'closed') where.status = { [Op.in]: [STATUS.RESOLVED, STATUS.CLOSED] };
  // One order's tickets (the order screen).
  if (bookingId !== undefined && bookingId !== '') where.bookingId = toId(bookingId) || 0;
  const lim = Math.min(Math.max(Number(limit) || 20, 1), 50);
  const pg = Math.max(Number(page) || 1, 1);
  const cfg = await settings();
  const { rows, count } = await supportTicket.findAndCountAll({
    where,
    order: [['lastMessageAt', 'DESC'], ['id', 'DESC']],
    limit: lim,
    offset: (pg - 1) * lim,
  });
  const unread = await supportTicket.sum('shopUnread', { where: shopUnreadWhere(viewer) });
  return {
    tickets: rows.map((t) => {
      t.shopReplyBy = t.shopAskedAt ? new Date(new Date(t.shopAskedAt).getTime() + cfg.shopReplyHours * 3600000) : null;
      return summaryJson(t, 'shop', viewer, cfg);
    }),
    unread: Number(unread) || 0,
    pagination: { page: pg, limit: lim, total: count, totalPages: Math.max(1, Math.ceil(count / lim)) },
  };
}

async function shopTicketRow(viewer, ticketId) {
  const t = await supportTicket.findOne({ where: { id: toId(ticketId) || 0, ...shopWhere(viewer) } });
  if (!t) throw new NotFoundError('Ticket not found');
  return t;
}

async function getShopTicket(viewer, ticketId, { markRead = true } = {}) {
  const t = await shopTicketRow(viewer, ticketId);
  if (markRead && staffUnread(t, viewer)) await t.update({ shopUnread: 0 });
  const cfg = await settings();
  const thread = await threadFor(t.id, [CHANNEL.SHOP], viewer);
  // Money given to the shop is written on the ticket by the system: the owner's business, not a driver's.
  const messages =
    viewer.role === catalog.STAFF_ROLES.DRIVER ? thread.messages.filter((m) => !(m.from === 'admin' && m.isAuto)) : thread.messages;
  // The customer's own photos (not their messages or contact details) so the shop can check the item.
  const customerPhotos =
    t.raisedBy === 'shop'
      ? []
      : (await supportTicketAttachment.findAll({ where: { ticketId: t.id, channel: CHANNEL.CUSTOMER, uploadedByType: 'customer' }, order: [['id', 'ASC']] })).map(attachmentJson);
  t.shopReplyBy = t.shopAskedAt ? new Date(new Date(t.shopAskedAt).getTime() + cfg.shopReplyHours * 3600000) : null;
  return {
    ...summaryJson(t, 'shop', viewer, cfg),
    feedback: feedbackJson(t, cfg, isRaiser(t, viewer)),
    promise: t.raisedBy === 'shop' ? promiseFor(cfg, t.priority) : null,
    raisedBy: t.raisedBy,
    isPrivate: catalog.PRIVATE_STAFF_CODES.includes(t.categoryCode),
    problem: t.raisedBy === 'shop' ? t.description : null,
    items: t.items || [],
    customerPhotos,
    replyHours: cfg.shopReplyHours,
    maxPhotos: cfg.maxPhotos,
    canReply: t.status !== STATUS.CLOSED,
    messages,
  };
}

async function shopReply(viewer, ticketId, { body, uploaded = [] }) {
  const t = await shopTicketRow(viewer, ticketId);
  if (t.status === STATUS.CLOSED) throw new ConflictError('This ticket is closed.');
  const cfg = await settings();
  const text = clean(body, MESSAGE_MAX);
  if (!text && !(uploaded || []).length) throw new ValidationError('Write a message or add a photo.');
  checkPhotoCount(uploaded, cfg);
  const shopName = t.laundryShopId ? await shopNameFor(t.laundryShopId) : await shopNameForOwner(viewer.shopUserId);
  const senderName = staffSenderName(viewer, shopName);
  const actor = { type: 'shop', id: viewer.id, name: senderName };
  // The owner or a manager answering on a colleague's ticket: that colleague is told.
  const colleagueId = t.raisedBy === 'shop' && t.raisedByUserId && !isRaiser(t, viewer) ? t.raisedByUserId : null;
  await models.sequelize.transaction(async (transaction) => {
    const m = await supportTicketMessage.create(
      { ticketId: t.id, channel: CHANNEL.SHOP, senderType: 'shop', senderId: actor.id, senderName, body: text },
      { transaction }
    );
    await saveAttachments(t.id, m.id, CHANNEL.SHOP, { type: 'shop', id: actor.id }, uploaded, transaction);
    const patch = { lastMessageAt: new Date(), adminUnread: literal('adminUnread + 1') };
    const reopens = t.status === STATUS.RESOLVED && t.raisedBy === 'shop';
    // A late word on a solved customer ticket does not put it back on support's list.
    if (OPEN_STATUSES.includes(t.status) || reopens) patch.awaitingReplySince = t.awaitingReplySince || new Date();
    if (colleagueId) patch.shopUnread = literal('shopUnread + 1');
    if (t.shopAskedAt && !t.shopAnsweredAt) {
      patch.shopAnsweredAt = new Date();
      await logEvent(t.id, 'shop_answered', actor, {}, transaction);
    }
    if (t.status === STATUS.WAITING_SHOP) {
      patch.status = STATUS.IN_PROGRESS;
      await logEvent(t.id, 'status', actor, { from: t.status, to: STATUS.IN_PROGRESS, note: 'Shop replied' }, transaction);
    } else if (reopens) {
      patch.status = STATUS.IN_PROGRESS;
      patch.confirmedAt = null;
      patch.resolvedAt = null;
      await logEvent(t.id, 'reopened', actor, { from: STATUS.RESOLVED, to: STATUS.IN_PROGRESS }, transaction);
    }
    await supportTicket.update(patch, { where: { id: t.id }, transaction });
    await logEvent(t.id, 'message', actor, { to: CHANNEL.SHOP, note: (uploaded || []).length ? `${uploaded.length} photo(s)` : null }, transaction);
  });
  alertAdmins(t, `Shop replied on ${t.ticketNumber}`, text.slice(0, 120) || 'Photo added');
  if (colleagueId) {
    pushTo(colleagueId, `Reply on ${t.ticketNumber}`, text.slice(0, 140) || 'Photo added', { ticketId: String(t.id), audience: 'shop' });
  }
  return getShopTicket(viewer, t.id);
}

// ─── "it's sorted" and the rating ───────────────────────────────────────────

const RATING_COMMENT_MAX = 500;

/** 1-5, or null when none was given. */
function ratingOf(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 5) throw new ValidationError('Choose 1 to 5 stars.');
  return n;
}

/**
 * The person who raised the ticket says it is sorted, and may rate the help (now or later).
 * An open ticket becomes solved, and a reply still reopens it like any solved ticket. Tapping
 * twice changes nothing.
 */
async function confirmSolved(t, actor, { rating, comment }) {
  const stars = ratingOf(rating);
  const open = OPEN_STATUSES.includes(t.status);
  if (t.status === STATUS.CLOSED && stars == null) throw new ConflictError('This ticket is already closed.');
  const now = new Date();
  const patch = {};
  if (t.status !== STATUS.CLOSED && !t.confirmedAt) patch.confirmedAt = now;
  if (open) Object.assign(patch, { status: STATUS.RESOLVED, resolvedAt: now, resolutionNote: null, awaitingReplySince: null });
  if (stars != null) Object.assign(patch, { rating: stars, ratingComment: clean(comment, RATING_COMMENT_MAX) || null, ratedAt: now });
  if (!Object.keys(patch).length) return;
  await models.sequelize.transaction(async (transaction) => {
    // Only from the status we read: support may have closed or reopened it meanwhile.
    const [changed] = await supportTicket.update(patch, { where: { id: t.id, status: t.status }, transaction });
    if (!changed) throw new ConflictError('This ticket has just changed. Open it again to see it.');
    if (open) await logEvent(t.id, 'status', actor, { from: t.status, to: STATUS.RESOLVED, note: 'They said it is sorted' }, transaction);
    if (patch.confirmedAt) await logEvent(t.id, 'confirmed', actor, {}, transaction);
    if (stars != null) await logEvent(t.id, 'rated', actor, { to: String(stars), note: patch.ratingComment }, transaction);
  });
  if (stars != null && stars <= 2) {
    alertAdmins(t, `${stars}-star rating on ${t.ticketNumber}`, patch.ratingComment || t.subject);
  }
}

async function customerConfirm(customerId, ticketId, body = {}) {
  const t = await customerTicketRow(customerId, ticketId);
  const customer = await users.findByPk(customerId, { attributes: ['id', 'firstName', 'lastName'] });
  await confirmSolved(t, { type: 'customer', id: customerId, name: fullName(customer) }, body);
  return getCustomerTicket(customerId, t.id);
}

/** Only the person who wrote it: an owner cannot close a driver's report for them. */
async function shopConfirm(viewer, ticketId, body = {}) {
  const t = await shopTicketRow(viewer, ticketId);
  if (!isRaiser(t, viewer)) throw new ForbiddenError('Only the person who reported this can say it is sorted.');
  await confirmSolved(t, { type: 'shop', id: viewer.id, name: fullName(viewer) }, body);
  return getShopTicket(viewer, t.id);
}

// ─── admin side ─────────────────────────────────────────────────────────────

const QUEUES = Object.freeze(['all', 'needs_reply', 'overdue', 'unassigned', 'mine', 'waiting', 'safety', 'shop', 'manual_review', 'resolved', 'closed']);

function adminScope(authz = {}) {
  const where = {};
  if (!authz.isPlatformAdmin && authz.zoneId) where.zoneId = authz.zoneId;
  // Safety tickets (supervisor team) are for platform staff, not zone staff.
  if (!authz.isPlatformAdmin && authz.roleScope === 'zone') where.categoryCode = { [Op.notIn]: [...catalog.PLATFORM_ONLY_CODES] };
  return where;
}

/** Past the reply time promised for its priority. */
function overdueWhere(cfg, now = new Date()) {
  return {
    status: { [Op.in]: [...OPEN_STATUSES] },
    [Op.or]: catalog.PRIORITIES.map((priority) => ({
      priority,
      awaitingReplySince: { [Op.lt]: new Date(now.getTime() - (cfg.promiseHours[priority] || cfg.promiseHours.normal) * 3600000) },
    })),
  };
}

function queueWhere(queue, adminId, cfg) {
  switch (queue) {
    case 'needs_reply':
      return { awaitingReplySince: { [Op.ne]: null }, status: { [Op.in]: [...OPEN_STATUSES] } };
    case 'overdue':
      return overdueWhere(cfg);
    case 'unassigned':
      return { assignedAdminId: null, status: { [Op.in]: [...OPEN_STATUSES] } };
    case 'mine':
      return { assignedAdminId: adminId, status: { [Op.in]: [...OPEN_STATUSES] } };
    case 'waiting':
      return { status: { [Op.in]: [STATUS.WAITING_CUSTOMER, STATUS.WAITING_SHOP] } };
    case 'safety':
      return { raisedBy: 'shop', categoryCode: { [Op.in]: [...catalog.SAFETY_CODES] }, status: { [Op.in]: [...OPEN_STATUSES] } };
    case 'shop':
      return { raisedBy: 'shop', status: { [Op.in]: [...OPEN_STATUSES] } };
    case 'manual_review':
      return { manualReview: true, status: { [Op.in]: [...OPEN_STATUSES] } };
    case 'resolved':
      return { status: STATUS.RESOLVED };
    case 'closed':
      return { status: STATUS.CLOSED };
    // Every status: the tickets listed on one order's or one customer's page.
    case 'any':
      return {};
    default:
      return { status: { [Op.in]: [...OPEN_STATUSES] } };
  }
}

const PRIORITY_ORDER = literal("FIELD(`supportTicket`.`priority`, 'urgent', 'high', 'normal', 'low')");

async function adminList({ authz = {}, adminId, queue = 'all', status, priority, category, source, raisedBy, raisedByRole, shopUserId, zoneId, bookingId, customerId, q, from, to, page = 1, limit = 25 } = {}) {
  const cfg = await settings();
  const scope = adminScope(authz);
  // The zone scope stays apart: a queue or filter on the same column must narrow it, not replace it.
  const where = { ...queueWhere(QUEUES.includes(queue) || queue === 'any' ? queue : 'all', adminId, cfg), [Op.and]: [scope] };
  if (status && catalog.STATUS_LABELS[status]) where.status = status;
  if (priority && catalog.PRIORITIES.includes(priority)) where.priority = priority;
  if (category) where.categoryCode = String(category);
  if (source && catalog.SOURCES.includes(source)) where.source = source;
  if (raisedBy && ['customer', 'shop', 'admin'].includes(raisedBy)) where.raisedBy = raisedBy;
  if (raisedByRole && Object.values(catalog.STAFF_ROLES).includes(raisedByRole)) {
    where.raisedBy = 'shop';
    where.raisedByRole = raisedByRole;
  }
  if (toId(shopUserId)) where.shopUserId = toId(shopUserId);
  if (toId(bookingId)) where.bookingId = toId(bookingId);
  if (toId(customerId)) where.customerId = toId(customerId);
  if (authz.isPlatformAdmin && toId(zoneId)) where.zoneId = toId(zoneId);
  if (from || to) {
    where.createdAt = {};
    if (from && !Number.isNaN(Date.parse(from))) where.createdAt[Op.gte] = new Date(from);
    if (to && !Number.isNaN(Date.parse(to))) where.createdAt[Op.lte] = new Date(new Date(to).getTime() + 86399999);
  }
  const term = clean(q, 80);
  if (term) {
    const like = `%${term.replace(/[%_]/g, '')}%`;
    const customerIds = (
      await users.findAll({
        where: {
          userTypeId: 2,
          [Op.or]: [
            { firstName: { [Op.like]: like } },
            { lastName: { [Op.like]: like } },
            { email: { [Op.like]: like } },
            { phoneNum: { [Op.like]: like } },
            literal(`CONCAT(firstName, ' ', lastName) LIKE ${models.sequelize.escape(like)}`),
          ],
        },
        attributes: ['id'],
        limit: 200,
      })
    ).map((u) => u.id);
    where[Op.and].push(
      {
        [Op.or]: [
          { ticketNumber: { [Op.like]: like } },
          { orderTrackId: { [Op.like]: like } },
          { raisedByName: { [Op.like]: like } },
          ...(customerIds.length ? [{ customerId: { [Op.in]: customerIds } }] : []),
        ],
      }
    );
  }
  const lim = Math.min(Math.max(Number(limit) || 25, 1), 100);
  const pg = Math.max(Number(page) || 1, 1);
  const { rows, count } = await supportTicket.findAndCountAll({
    where,
    include: [
      { model: users, as: 'customer', attributes: ['id', 'firstName', 'lastName'] },
      { model: users, as: 'assignee', attributes: ['id', 'firstName', 'lastName'] },
    ],
    // Lists of people waiting: the longest wait first within each priority.
    order: [
      ...(queue === 'any' ? [] : [[PRIORITY_ORDER, 'ASC']]),
      ...(['needs_reply', 'overdue'].includes(queue) ? [['awaitingReplySince', 'ASC']] : [['lastMessageAt', 'DESC']]),
      ['id', 'DESC'],
    ],
    limit: lim,
    offset: (pg - 1) * lim,
    distinct: true,
  });
  const shopNames = new Map();
  for (const t of rows) {
    const key = t.laundryShopId ? `a${t.laundryShopId}` : t.shopUserId ? `u${t.shopUserId}` : null;
    if (key && !shopNames.has(key)) {
      shopNames.set(key, t.laundryShopId ? await shopNameFor(t.laundryShopId) : await shopNameForOwner(t.shopUserId));
    }
  }
  const last = await lastRaiserMessages(rows);
  return {
    tickets: rows.map((t) => ({
      lastMessage: last.get(t.id) || null,
      replyClock: progress.replyClock(t, cfg.promiseHours),
      rating: t.rating ?? null,
      confirmedAt: t.confirmedAt || null,
      id: t.id,
      ticketNumber: t.ticketNumber,
      subject: t.subject,
      category: t.categoryCode,
      status: t.status,
      statusLabel: catalog.STATUS_LABELS[t.status],
      priority: t.priority,
      source: t.source,
      sourceLabel: catalog.SOURCE_LABELS[t.source],
      raisedBy: t.raisedBy,
      raisedByName: t.raisedByName || null,
      raisedByRole: t.raisedByRole || null,
      safety: t.raisedBy === 'shop' && catalog.SAFETY_CODES.includes(t.categoryCode),
      manualReview: Boolean(t.manualReview),
      orderTrackId: t.orderTrackId,
      bookingId: t.bookingId,
      customer: t.customer ? { id: t.customer.id, name: fullName(t.customer) } : null,
      shopName: shopNames.get(t.laundryShopId ? `a${t.laundryShopId}` : `u${t.shopUserId}`) || null,
      assignee: t.assignee ? { id: t.assignee.id, name: fullName(t.assignee) } : null,
      adminUnread: t.adminUnread,
      waitingOnShopSince: t.status === STATUS.WAITING_SHOP ? t.shopAskedAt : null,
      lastMessageAt: t.lastMessageAt || t.createdAt,
      createdAt: t.createdAt,
    })),
    counts: await adminQueueCounts({ authz, adminId, cfg }),
    pagination: { page: pg, limit: lim, total: count, totalPages: Math.max(1, Math.ceil(count / lim)) },
  };
}

/** Newest message people wrote on each ticket (not automatic ones, not internal notes). */
async function lastRaiserMessages(rows) {
  const out = new Map();
  if (!rows.length) return out;
  const found = await models.sequelize.query(
    `SELECT m.ticketId, m.senderType, m.body FROM support_ticket_messages m
       JOIN (SELECT ticketId, MAX(id) AS id FROM support_ticket_messages
              WHERE ticketId IN (:ids) AND channel <> 'internal' AND senderType <> 'system' AND isAuto = 0
              GROUP BY ticketId) x ON x.id = m.id`,
    { replacements: { ids: rows.map((t) => t.id) }, type: models.sequelize.QueryTypes.SELECT }
  );
  for (const m of found) out.set(m.ticketId, { from: m.senderType, text: clean(m.body, 160) || 'Photo' });
  return out;
}

async function adminQueueCounts({ authz = {}, adminId, cfg }) {
  const conf = cfg || (await settings());
  const scope = adminScope(authz);
  const out = {};
  for (const queue of QUEUES) {
    out[queue] = await supportTicket.count({ where: { ...queueWhere(queue, adminId, conf), [Op.and]: [scope] } });
  }
  return out;
}

/**
 * How support is doing: what is waiting now, and the last `days` days (reply time, time to
 * solve, ratings, and the problems people report most). Same zone rules as the list.
 */
async function adminOverview({ authz = {}, days = 30 }) {
  const cfg = await settings();
  const span = Math.min(Math.max(Number(days) || 30, 1), 365);
  const since = new Date(Date.now() - span * 86400000);
  const scope = adminScope(authz);
  const count = (where) => supportTicket.count({ where: { ...where, [Op.and]: [scope] } });
  const [open, needsReply, overdue, unassigned, rows] = await Promise.all([
    count(queueWhere('all')),
    count(queueWhere('needs_reply')),
    count(overdueWhere(cfg)),
    count(queueWhere('unassigned')),
    supportTicket.findAll({
      where: { createdAt: { [Op.gte]: since }, [Op.and]: [scope] },
      attributes: ['id', 'categoryCode', 'subject', 'raisedBy', 'raisedByRole', 'status', 'priority', 'createdAt', 'firstRespondedAt', 'resolvedAt', 'rating'],
      raw: true,
    }),
  ]);
  const hoursBetween = (a, b) => (new Date(b) - new Date(a)) / 3600000;
  const average = (list) => (list.length ? Math.round((list.reduce((s, n) => s + n, 0) / list.length) * 10) / 10 : null);
  const replied = rows.filter((t) => t.firstRespondedAt);
  const solved = rows.filter((t) => t.resolvedAt);
  const rated = rows.filter((t) => t.rating != null);
  const promised = (t) => cfg.promiseHours[t.priority] || cfg.promiseHours.normal;
  const inTime = replied.filter((t) => hoursBetween(t.createdAt, t.firstRespondedAt) <= promised(t));
  // Still no reply and the time has passed: counted as late, or a full inbox would look perfect.
  const unanswered = rows.filter((t) => !t.firstRespondedAt && OPEN_STATUSES.includes(t.status) && hoursBetween(t.createdAt, new Date()) > promised(t));
  const due = replied.length + unanswered.length;
  const problems = new Map();
  const people = { customer: 0, driver: 0, shop: 0 };
  for (const t of rows) {
    const p = problems.get(t.categoryCode) || { code: t.categoryCode, label: t.subject, count: 0, open: 0 };
    p.count += 1;
    if (OPEN_STATUSES.includes(t.status)) p.open += 1;
    problems.set(t.categoryCode, p);
    people[t.raisedBy !== 'shop' ? 'customer' : t.raisedByRole === 'driver' ? 'driver' : 'shop'] += 1;
  }
  return {
    days: span,
    now: { open, needsReply, overdue, unassigned },
    created: rows.length,
    solved: solved.length,
    firstReplyHours: average(replied.map((t) => hoursBetween(t.createdAt, t.firstRespondedAt))),
    repliedInTimePercent: due ? Math.round((inTime.length / due) * 100) : null,
    neverAnsweredLate: unanswered.length,
    solveHours: average(solved.map((t) => hoursBetween(t.createdAt, t.resolvedAt))),
    rating: { average: average(rated.map((t) => Number(t.rating))), count: rated.length },
    raisedBy: people,
    topProblems: [...problems.values()].sort((a, b) => b.count - a.count).slice(0, 5),
  };
}

async function adminTicketRow(authz, ticketId) {
  const t = await supportTicket.findOne({ where: { id: toId(ticketId) || 0, ...adminScope(authz) } });
  if (!t) throw new NotFoundError('Ticket not found');
  return t;
}

async function orderPanel(t) {
  if (!t.bookingId) return null;
  const b = await booking.findByPk(t.bookingId);
  if (!b) return null;
  const q = (sql, replacements) => models.sequelize.query(sql, { replacements, type: models.sequelize.QueryTypes.SELECT });
  const [statusRow] = await q('SELECT title FROM bookingStatuses WHERE id = :id', { id: b.bookingStatusId });
  const timeline = await q(
    `SELECT h.createdAt AS at, s.title AS status, h.actorType
       FROM bookingHistories h LEFT JOIN bookingStatuses s ON s.id = h.bookingStatusId
      WHERE h.bookingId = :id ORDER BY h.id`,
    { id: b.id }
  );
  const refunds = await q(
    `SELECT id, amount, currency, mode, channel, reason, status, createdAt FROM booking_refunds
      WHERE bookingId = :id AND deletedAt IS NULL ORDER BY id`,
    { id: b.id }
  ).catch(() => []);
  // What the cancellation itself gave back is in the customer's ledger, not in booking_refunds.
  const cancelRefund = await cancelRefundRow(b.id);
  if (cancelRefund) refunds.unshift(cancelRefund);
  const proofs = await q('SELECT imgUpload, deliveryType, noOfItems, noOfBags, note, createdAt FROM proofOfDeliveries WHERE bookingId = :id ORDER BY id', { id: b.id }).catch(() => []);
  const driverIds = [b.driverId, b.deliveryDriverId].filter(Boolean);
  const drivers = driverIds.length ? await users.findAll({ where: { id: { [Op.in]: driverIds } }, attributes: ['id', 'firstName', 'lastName'] }) : [];
  const dName = (id) => fullName(drivers.find((d) => d.id === id)) || null;
  // Booked days as stored (wall-clock dates in the order's time zone), not shifted by any zone.
  const [days] = await q(
    "SELECT DATE_FORMAT(collectionDate, '%Y-%m-%d') AS collectionDay, DATE_FORMAT(deliveryDate, '%Y-%m-%d') AS deliveryDay FROM bookings WHERE id = :id",
    { id: b.id }
  );
  let timeZone = null;
  try {
    timeZone = await resolveBookingOperationalTimeZone(b);
  } catch (_) {
    timeZone = null; // no zone configured: shown without a comparison ("Done" / "Not scheduled")
  }
  const cancelled = catalog.orderStageOf(b.bookingStatusId) === catalog.ORDER_STAGE.CANCELLED;
  const now = new Date();
  const partTiming = (p) => orderTiming.legTiming({ date: p.date, from: p.from, to: p.to, completedAt: p.completedAt, timeZone, cancelled, now });
  const collection = { date: days?.collectionDay || null, from: b.collectionTimeFrom, to: b.collectionTimeTo, completedAt: b.pickupCompletedAt, driver: dName(b.driverId) };
  const delivery = { date: days?.deliveryDay || null, from: b.deliveryTimeFrom, to: b.deliveryTimeTo, completedAt: b.deliveryCompletedAt, driver: dName(b.deliveryDriverId) };
  const otherTickets = await supportTicket.findAll({
    where: { bookingId: b.id, id: { [Op.ne]: t.id } },
    attributes: ['id', 'ticketNumber', 'subject', 'status', 'createdAt'],
    order: [['id', 'DESC']],
  });
  return {
    bookingId: b.id,
    orderTrackId: b.orderTrackId,
    status: statusRow?.title || null,
    stage: catalog.orderStageOf(b.bookingStatusId),
    createdAt: b.createdAt,
    collection: { ...collection, timing: partTiming(collection) },
    delivery: { ...delivery, timing: partTiming(delivery) },
    timeZone,
    paymentType: b.paymentType,
    invoiceStatus: b.invoiceStatus,
    subTotal: b.subTotal != null ? Number(b.subTotal) : null,
    orderAmount: b.orderAmount != null ? Number(b.orderAmount) : null,
    totalItems: b.totalItems,
    lines: await orderLines(b.id),
    timeline,
    refunds: refunds.map((r) => ({ ...r, amount: Number(r.amount) })),
    refundedTotal: refunds.filter((r) => r.status !== 'failed').reduce((s, r) => s + Number(r.amount || 0), 0),
    proofs,
    ...(await orderDetails.adminOrderExtras(b)),
    otherTickets: otherTickets.map((o) => ({ id: o.id, ticketNumber: o.ticketNumber, subject: o.subject, status: o.status, createdAt: o.createdAt })),
  };
}

/** The refund a cancellation gave back to the card, shaped like a booking_refunds row; or null. */
async function cancelRefundRow(bookingId) {
  try {
    const { byCancellation } = await require('../payments/cancellationRefund').cardRefundsOf(bookingId);
    if (!(byCancellation > 0)) return null;
    const row = await models.wallet.findOne({
      where: { bookingId, referenceType: 'customer_refund' },
      attributes: ['currency', 'createdAt'],
      raw: true,
    });
    return { id: null, amount: byCancellation, currency: row?.currency || null, mode: 'cancellation', channel: 'card', reason: 'Order cancelled', status: 'succeeded', createdAt: row?.createdAt || null };
  } catch (err) {
    console.warn(`[support] cancellation refund of booking ${bookingId} not read:`, err?.message || err);
    return null;
  }
}

async function customerPanel(t) {
  if (!t.customerId) return null;
  const c = await users.findByPk(t.customerId, { attributes: ['id', 'firstName', 'lastName', 'email', 'phoneNum', 'countryCode', 'createdAt', 'status'] });
  if (!c) return null;
  const q = (sql, replacements) => models.sequelize.query(sql, { replacements, type: models.sequelize.QueryTypes.SELECT });
  const [orders] = await q(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN bookingStatusId IN (16,17) THEN 1 ELSE 0 END) AS completed,
            SUM(CASE WHEN bookingStatusId IN (16,17) THEN COALESCE(orderAmount,0) ELSE 0 END) AS spend
       FROM bookings WHERE customerId = :id AND deletedAt IS NULL`,
    { id: c.id }
  );
  const [refund90] = await q(
    `SELECT COUNT(*) AS n, COALESCE(SUM(r.amount),0) AS amount FROM booking_refunds r JOIN bookings b ON b.id = r.bookingId
      WHERE b.customerId = :id AND r.deletedAt IS NULL AND r.status <> 'failed' AND r.createdAt >= :since`,
    { id: c.id, since: new Date(Date.now() - 90 * 86400000) }
  ).catch(() => [{ n: 0, amount: 0 }]);
  // Refunds given by cancellations (an admin refund on the same order is already counted above).
  const [cancel90] = await q(
    `SELECT COUNT(*) AS n, COALESCE(SUM(w.amount),0) AS amount FROM wallets w
      WHERE w.userId = :id AND w.referenceType = 'customer_refund' AND w.status = 'completed' AND w.deletedAt IS NULL
        AND w.description LIKE '%refund for cancelled booking%' AND w.createdAt >= :since
        AND NOT EXISTS (SELECT 1 FROM booking_refunds r WHERE r.bookingId = w.bookingId AND r.deletedAt IS NULL AND r.status <> 'failed')`,
    { id: c.id, since: new Date(Date.now() - 90 * 86400000) }
  ).catch(() => [{ n: 0, amount: 0 }]);
  refund90.n = Number(refund90.n) + Number(cancel90.n);
  refund90.amount = Number(refund90.amount) + Number(cancel90.amount);
  const [credit90] = await q(
    `SELECT COALESCE(SUM(amount),0) AS amount FROM customer_credit_entries
      WHERE customerId = :id AND amount > 0 AND createdAt >= :since`,
    { id: c.id, since: new Date(Date.now() - 90 * 86400000) }
  ).catch(() => [{ amount: 0 }]);
  const exclusions = await q(
    `SELECT e.id, e.reason, e.createdAt, bi.shopName FROM customerShopExclusions e
       LEFT JOIN bussinessInformations bi ON bi.shopAddressId = e.shopAddressId
      WHERE e.customerId = :id ORDER BY e.id DESC`,
    { id: c.id }
  ).catch(() => []);
  const pastTickets = await supportTicket.findAll({
    where: { customerId: c.id, id: { [Op.ne]: t.id } },
    attributes: ['id', 'ticketNumber', 'subject', 'status', 'createdAt'],
    order: [['id', 'DESC']],
    limit: 10,
  });
  return {
    id: c.id,
    name: fullName(c),
    email: c.email,
    phone: c.phoneNum ? `${c.countryCode || ''}${c.phoneNum}` : null,
    customerSince: c.createdAt,
    blocked: isUserBlocked(c.status),
    orders: { total: Number(orders?.total) || 0, completed: Number(orders?.completed) || 0, spend: Number(orders?.spend) || 0 },
    refundsLast90Days: { count: Number(refund90?.n) || 0, amount: Number(refund90?.amount) || 0 },
    creditLast90Days: Number(credit90?.amount) || 0,
    shopExclusions: exclusions,
    pastTickets: pastTickets.map((p) => ({ id: p.id, ticketNumber: p.ticketNumber, subject: p.subject, status: p.status, createdAt: p.createdAt })),
  };
}

async function shopPanel(t) {
  if (!t.shopUserId) return null;
  const owner = await users.findByPk(t.shopUserId, { attributes: ['id', 'firstName', 'lastName', 'email', 'phoneNum', 'countryCode'] });
  if (!owner) return null;
  const q = (sql, replacements) => models.sequelize.query(sql, { replacements, type: models.sequelize.QueryTypes.SELECT });
  const shopAddressId = t.laundryShopId;
  const [biz] = shopAddressId
    ? await q('SELECT id, shopName FROM bussinessInformations WHERE shopAddressId = :id LIMIT 1', { id: shopAddressId })
    : await q('SELECT id, shopName, shopAddressId FROM bussinessInformations WHERE agentId = :id LIMIT 1', { id: owner.id }).catch(() => []);
  const [stats] = biz?.id ? await q('SELECT avgRating, publishedCount FROM shopReviewStats WHERE businessInfoId = :id LIMIT 1', { id: biz.id }).catch(() => []) : [];
  const [zoneRow] = t.zoneId ? await q('SELECT name FROM zones WHERE id = :id', { id: t.zoneId }) : [];
  const shopIds = (await models.addressDb.findAll({ where: { userId: owner.id }, attributes: ['id'] })).map((a) => a.id);
  const [orders] = shopIds.length
    ? await q('SELECT COUNT(*) AS n FROM bookings WHERE laundryShopId IN (:ids) AND bookingStatusId IN (16,17,21,22,23) AND deletedAt IS NULL', { ids: shopIds })
    : [{ n: 0 }];
  const tickets = await supportTicket.count({ where: { shopUserId: owner.id, raisedBy: { [Op.ne]: 'shop' } } });
  const answered = await supportTicket.findAll({
    where: { shopUserId: owner.id, shopAskedAt: { [Op.ne]: null }, shopAnsweredAt: { [Op.ne]: null } },
    attributes: ['shopAskedAt', 'shopAnsweredAt'],
    limit: 200,
    order: [['id', 'DESC']],
  });
  const avgReplyHours = answered.length
    ? Math.round((answered.reduce((s, r) => s + (new Date(r.shopAnsweredAt) - new Date(r.shopAskedAt)), 0) / answered.length / 3600000) * 10) / 10
    : null;
  const delivered = Number(orders?.n) || 0;
  return {
    ownerId: owner.id,
    shopName: biz?.shopName || null,
    ownerName: fullName(owner),
    email: owner.email,
    phone: owner.phoneNum ? `${owner.countryCode || ''}${owner.phoneNum}` : null,
    zone: zoneRow?.name || null,
    rating: stats ? { average: Number(stats.avgRating) || 0, count: Number(stats.publishedCount) || 0 } : null,
    deliveredOrders: delivered,
    ticketsTotal: tickets,
    ticketsPer100Orders: delivered ? Math.round((tickets / delivered) * 1000) / 10 : null,
    avgReplyHours,
  };
}

/** The shop person who wrote the ticket, with the number to call them on (a driver at the roadside). */
async function staffRaiserPanel(t) {
  if (t.raisedBy !== 'shop' || !t.raisedByUserId) return null;
  const u = await users.findByPk(t.raisedByUserId, { attributes: ['id', 'firstName', 'lastName', 'phoneNum', 'countryCode'] });
  return {
    id: t.raisedByUserId,
    name: fullName(u) || t.raisedByName || null,
    role: t.raisedByRole || null,
    roleLabel: catalog.STAFF_ROLE_LABELS[t.raisedByRole] || null,
    phone: u?.phoneNum ? `${u.countryCode || ''}${u.phoneNum}` : null,
    isPrivate: catalog.PRIVATE_STAFF_CODES.includes(t.categoryCode),
  };
}

async function adminGet(authz, admin, ticketId) {
  const t = await adminTicketRow(authz, ticketId);
  if (t.adminUnread) await t.update({ adminUnread: 0 });
  // One "viewed" row per admin per 5 minutes (page refreshes don't flood the audit log).
  const seenRecently = await supportTicketEvent.count({
    where: { ticketId: t.id, action: 'viewed', actorId: admin.id, createdAt: { [Op.gte]: new Date(Date.now() - 5 * 60000) } },
  });
  if (!seenRecently) await logEvent(t.id, 'viewed', { type: 'admin', id: admin.id, name: admin.name });
  const [thread, events, assignee, category] = await Promise.all([
    threadFor(t.id, [CHANNEL.CUSTOMER, CHANNEL.SHOP, CHANNEL.INTERNAL]),
    supportTicketEvent.findAll({ where: { ticketId: t.id, action: { [Op.ne]: 'viewed' } }, order: [['id', 'ASC']] }),
    t.assignedAdminId ? users.findByPk(t.assignedAdminId, { attributes: ['id', 'firstName', 'lastName'] }) : null,
    supportTicketCategory.findByPk(t.categoryId),
  ]);
  const cfg = await settings();
  const [order, customer, shop] = await Promise.all([orderPanel(t), customerPanel(t), shopPanel(t)]);
  const compensation = await require('./supportCompensationService').forTicket(t);
  const recentViewers = await supportTicketEvent.findAll({
    where: { ticketId: t.id, action: 'viewed', actorId: { [Op.ne]: admin.id }, createdAt: { [Op.gte]: new Date(Date.now() - 5 * 60000) } },
    attributes: ['actorId', 'actorName'],
    group: ['actorId', 'actorName'],
  });
  const safety = t.raisedBy === 'shop' && catalog.SAFETY_CODES.includes(t.categoryCode);
  const shopReplyBy = t.shopAskedAt ? new Date(new Date(t.shopAskedAt).getTime() + cfg.shopReplyHours * 3600000) : null;
  const clock = progress.replyClock(t, cfg.promiseHours);
  const lastShop = thread.messages.filter((m) => m.channel === CHANNEL.SHOP && m.from === 'shop').pop();
  const audience = t.raisedBy === 'shop' ? 'shop' : 'customer';
  return {
    replyClock: clock,
    nextStep: progress.nextStep(t, { clock, safety, shopReplyBy, hasShop: Boolean(shop), lastShopAt: lastShop?.createdAt }),
    timeSpent: progress.timeSpent(t, events),
    // What the person who raised it sees on their phone right now.
    theySee: progress.progressFor(t, audience, { promise: promiseFor(cfg, t.priority), reopenUntil: reopenUntilOf(t, cfg) }),
    confirmedAt: t.confirmedAt,
    rating: t.rating ?? null,
    ratingComment: t.ratingComment,
    id: t.id,
    ticketNumber: t.ticketNumber,
    subject: t.subject,
    category: category ? categoryJson(category) : { code: t.categoryCode },
    description: t.description,
    items: t.items || [],
    status: t.status,
    statusLabel: catalog.STATUS_LABELS[t.status],
    priority: t.priority,
    source: t.source,
    sourceLabel: catalog.SOURCE_LABELS[t.source],
    raisedBy: t.raisedBy,
    raisedByStaff: await staffRaiserPanel(t),
    safety,
    manualReview: Boolean(t.manualReview),
    manualReviewReason: t.manualReviewReason,
    contactPreference: t.contactPreference,
    contactTime: t.contactTime,
    guestEmail: t.guestEmail,
    appVersion: t.appVersion,
    deviceInfo: t.deviceInfo,
    assignee: assignee ? { id: assignee.id, name: fullName(assignee) } : null,
    shopAskedAt: t.shopAskedAt,
    shopAnsweredAt: t.shopAnsweredAt,
    shopReplyBy,
    firstRespondedAt: t.firstRespondedAt,
    promise: promiseFor(cfg, t.priority),
    resolvedAt: t.resolvedAt,
    resolutionNote: t.resolutionNote,
    closedAt: t.closedAt,
    createdAt: t.createdAt,
    messages: thread.messages,
    events: events.map((e) => ({ id: e.id, action: e.action, actorType: e.actorType, actorName: e.actorName, from: e.fromValue, to: e.toValue, note: e.note, at: e.createdAt })),
    alsoViewing: recentViewers.map((v) => v.actorName).filter(Boolean),
    panel: { order, customer, shop },
    compensation,
  };
}

/** Admin message on one of the three tabs. askShop moves the ticket to Waiting on shop. */
async function adminMessage(authz, admin, ticketId, { channel, body, uploaded = [], askShop = false, waitForCustomer = false }) {
  const t = await adminTicketRow(authz, ticketId);
  if (![CHANNEL.CUSTOMER, CHANNEL.SHOP, CHANNEL.INTERNAL].includes(channel)) throw new ValidationError('Choose Customer, Shop or Internal note.');
  if (t.status === STATUS.CLOSED) throw new ConflictError('This ticket is closed. Reopen it first.');
  if (channel === CHANNEL.CUSTOMER && !t.customerId) throw new ValidationError('This ticket has no customer.');
  if (channel === CHANNEL.SHOP && !t.shopUserId) throw new ValidationError('This ticket has no shop.');
  const text = clean(body, MESSAGE_MAX);
  if (!text) throw new ValidationError('Write a message.');
  const cfg = await settings();
  checkPhotoCount(uploaded, cfg);
  const actor = { type: 'admin', id: admin.id, name: admin.name };
  const now = new Date();

  await models.sequelize.transaction(async (transaction) => {
    const m = await supportTicketMessage.create(
      { ticketId: t.id, channel, senderType: 'admin', senderId: admin.id, senderName: admin.name, body: text },
      { transaction }
    );
    await saveAttachments(t.id, m.id, channel, { type: 'admin', id: admin.id }, uploaded, transaction);
    const patch = { lastMessageAt: now };
    if (channel === progress.raiserChannel(t)) patch.awaitingReplySince = null;
    if (!t.assignedAdminId) {
      patch.assignedAdminId = admin.id;
      await logEvent(t.id, 'assigned', actor, { to: admin.name, note: 'Took the ticket by replying' }, transaction);
    }
    let nextStatus = t.status;
    if (channel === CHANNEL.CUSTOMER) {
      patch.customerUnread = literal('customerUnread + 1');
      if (!t.firstRespondedAt) patch.firstRespondedAt = now;
      nextStatus = waitForCustomer ? STATUS.WAITING_CUSTOMER : [STATUS.NEW, STATUS.ASSIGNED].includes(t.status) ? STATUS.IN_PROGRESS : t.status;
    } else if (channel === CHANNEL.SHOP) {
      patch.shopUnread = literal('shopUnread + 1');
      if (askShop || !t.shopAskedAt) {
        patch.shopAskedAt = now;
        patch.shopAnsweredAt = null;
        await logEvent(t.id, 'shop_asked', actor, {}, transaction);
      }
      if (t.raisedBy === 'shop' && !t.firstRespondedAt) patch.firstRespondedAt = now;
      nextStatus = askShop && t.raisedBy !== 'shop' ? STATUS.WAITING_SHOP : [STATUS.NEW, STATUS.ASSIGNED].includes(t.status) ? STATUS.IN_PROGRESS : t.status;
    }
    if ([STATUS.RESOLVED].includes(t.status) && channel !== CHANNEL.INTERNAL) nextStatus = t.status; // a note after resolving does not reopen
    if (nextStatus !== t.status) {
      patch.status = nextStatus;
      await logEvent(t.id, 'status', actor, { from: t.status, to: nextStatus }, transaction);
    }
    await supportTicket.update(patch, { where: { id: t.id }, transaction });
    await logEvent(t.id, 'message', actor, { to: channel, note: (uploaded || []).length ? `${uploaded.length} photo(s)` : null }, transaction);
  });

  if (channel === CHANNEL.CUSTOMER) {
    const customer = await users.findByPk(t.customerId, { attributes: ['id', 'firstName', 'email'] });
    pushTo(t.customerId, `Reply on ${t.ticketNumber}`, text.slice(0, 140), { ticketId: String(t.id), audience: 'customer' });
    emailCustomer(t, customer, 'reply', { message: text });
  } else if (channel === CHANNEL.SHOP) {
    pushTo(
      shopRecipientId(t),
      t.raisedBy === 'shop' ? `Reply on ${t.ticketNumber}` : `Issue on order ${t.orderTrackId || t.ticketNumber}`,
      text.slice(0, 140),
      { ticketId: String(t.id), audience: 'shop' }
    );
  }
  return adminGet(authz, admin, t.id);
}

const ALLOWED_ADMIN_STATUSES = Object.freeze([
  STATUS.ASSIGNED,
  STATUS.IN_PROGRESS,
  STATUS.WAITING_CUSTOMER,
  STATUS.WAITING_SHOP,
  STATUS.RESOLVED,
  STATUS.CLOSED,
]);

async function adminSetStatus(authz, admin, ticketId, { status, note }) {
  const t = await adminTicketRow(authz, ticketId);
  if (!ALLOWED_ADMIN_STATUSES.includes(status) && status !== STATUS.NEW) throw new ValidationError('Unknown status');
  if (status === t.status) return adminGet(authz, admin, t.id);
  if (status === STATUS.WAITING_SHOP && !t.shopUserId) throw new ValidationError('This ticket has no shop.');
  if (status === STATUS.WAITING_CUSTOMER && !t.customerId) throw new ValidationError('This ticket has no customer.');
  const resolutionNote = clean(note, 1000);
  if (status === STATUS.RESOLVED && resolutionNote.length < 5) throw new ValidationError('Write what was done (the customer sees this).');
  const actor = { type: 'admin', id: admin.id, name: admin.name };
  const now = new Date();
  const patch = { status };
  if (status === STATUS.RESOLVED) {
    patch.resolvedAt = now;
    patch.resolutionNote = resolutionNote;
  }
  if (status === STATUS.CLOSED) patch.closedAt = now;
  if ([STATUS.RESOLVED, STATUS.CLOSED, STATUS.WAITING_CUSTOMER].includes(status)) patch.awaitingReplySince = null;
  if ([STATUS.NEW, STATUS.ASSIGNED, STATUS.IN_PROGRESS, STATUS.WAITING_CUSTOMER, STATUS.WAITING_SHOP].includes(status)) {
    patch.resolvedAt = null;
    patch.closedAt = null;
    patch.confirmedAt = null;
  }
  if (status === STATUS.ASSIGNED && !t.assignedAdminId) patch.assignedAdminId = admin.id;
  await models.sequelize.transaction(async (transaction) => {
    if (status === STATUS.RESOLVED && t.customerId && t.raisedBy !== 'shop') {
      await supportTicketMessage.create(
        { ticketId: t.id, channel: CHANNEL.CUSTOMER, senderType: 'admin', senderId: admin.id, senderName: admin.name, body: resolutionNote },
        { transaction }
      );
      patch.customerUnread = literal('customerUnread + 1');
      patch.lastMessageAt = now;
      if (!t.firstRespondedAt) patch.firstRespondedAt = now;
    }
    if (status === STATUS.RESOLVED && t.raisedBy === 'shop') {
      await supportTicketMessage.create(
        { ticketId: t.id, channel: CHANNEL.SHOP, senderType: 'admin', senderId: admin.id, senderName: admin.name, body: resolutionNote },
        { transaction }
      );
      patch.shopUnread = literal('shopUnread + 1');
      patch.lastMessageAt = now;
      if (!t.firstRespondedAt) patch.firstRespondedAt = now;
    }
    await supportTicket.update(patch, { where: { id: t.id }, transaction });
    await logEvent(t.id, 'status', actor, { from: t.status, to: status, note: resolutionNote || null }, transaction);
  });
  if (status === STATUS.RESOLVED) {
    const cfg = await settings();
    if (t.customerId && t.raisedBy !== 'shop') {
      const customer = await users.findByPk(t.customerId, { attributes: ['id', 'firstName', 'email'] });
      pushTo(t.customerId, `${t.ticketNumber} resolved`, resolutionNote.slice(0, 140), { ticketId: String(t.id), audience: 'customer' });
      emailCustomer(t, customer, 'resolved', { message: resolutionNote, reopenDays: cfg.reopenDays });
    } else if (t.raisedBy === 'shop') {
      pushTo(shopRecipientId(t), `${t.ticketNumber} resolved`, resolutionNote.slice(0, 140), { ticketId: String(t.id), audience: 'shop' });
    }
  }
  if (status === STATUS.WAITING_SHOP && !t.shopAskedAt) await t.update({ shopAskedAt: now });
  return adminGet(authz, admin, t.id);
}

/** The last message needs no answer ("thanks!"): take the ticket off the waiting list. */
async function adminNoReplyNeeded(authz, admin, ticketId) {
  const t = await adminTicketRow(authz, ticketId);
  if (!t.awaitingReplySince) return adminGet(authz, admin, t.id);
  if (!t.firstRespondedAt) throw new ValidationError('Send a first reply before you skip one.');
  await t.update({ awaitingReplySince: null });
  await logEvent(t.id, 'no_reply_needed', { type: 'admin', id: admin.id, name: admin.name });
  return adminGet(authz, admin, t.id);
}

async function adminAssign(authz, admin, ticketId, { assigneeId }) {
  const t = await adminTicketRow(authz, ticketId);
  const id = assigneeId === null || assigneeId === '' ? null : toId(assigneeId);
  let assignee = null;
  if (id) {
    assignee = await users.findOne({ where: { id, userTypeId: 1 }, attributes: ['id', 'firstName', 'lastName'] });
    if (!assignee) throw new ValidationError('That admin was not found.');
  }
  const actor = { type: 'admin', id: admin.id, name: admin.name };
  const prev = t.assignedAdminId ? await users.findByPk(t.assignedAdminId, { attributes: ['firstName', 'lastName'] }) : null;
  const fromStatus = t.status;
  const patch = { assignedAdminId: id };
  if (id && t.status === STATUS.NEW) patch.status = STATUS.ASSIGNED;
  if (!id && t.status === STATUS.ASSIGNED) patch.status = STATUS.NEW;
  await t.update(patch);
  await logEvent(t.id, 'assigned', actor, { from: prev ? fullName(prev) : 'Unassigned', to: assignee ? fullName(assignee) : 'Unassigned' });
  if (patch.status) await logEvent(t.id, 'status', actor, { from: fromStatus, to: patch.status });
  if (assignee && assignee.id !== admin.id) {
    pushTo(assignee.id, `Ticket ${t.ticketNumber} assigned to you`, `${t.subject}${t.orderTrackId ? ` · Order ${t.orderTrackId}` : ''}`, { ticketId: String(t.id), audience: 'admin' });
  }
  return adminGet(authz, admin, t.id);
}

async function adminSetPriority(authz, admin, ticketId, { priority }) {
  const t = await adminTicketRow(authz, ticketId);
  if (!catalog.PRIORITIES.includes(priority)) throw new ValidationError('Unknown priority');
  if (priority === t.priority) return adminGet(authz, admin, t.id);
  const from = t.priority;
  await t.update({ priority });
  await logEvent(t.id, 'priority', { type: 'admin', id: admin.id, name: admin.name }, { from, to: priority });
  return adminGet(authz, admin, t.id);
}

async function adminSetCategory(authz, admin, ticketId, { categoryCode }) {
  const t = await adminTicketRow(authz, ticketId);
  const audience = t.raisedBy === 'shop' ? 'shop' : 'customer';
  const c = await supportTicketCategory.findOne({ where: { code: String(categoryCode || ''), audience } });
  if (!c) throw new ValidationError('Unknown problem type');
  if (c.id === t.categoryId) return adminGet(authz, admin, t.id);
  const from = t.subject;
  await t.update({ categoryId: c.id, categoryCode: c.code, subject: catalog.subjectFor(c) });
  await logEvent(t.id, 'category', { type: 'admin', id: admin.id, name: admin.name }, { from, to: catalog.subjectFor(c) });
  return adminGet(authz, admin, t.id);
}

async function adminClearManualReview(authz, admin, ticketId, { note }) {
  const t = await adminTicketRow(authz, ticketId);
  if (!t.manualReview) return adminGet(authz, admin, t.id);
  await t.update({ manualReview: false });
  await logEvent(t.id, 'manual_review_cleared', { type: 'admin', id: admin.id, name: admin.name }, { note: clean(note, 500) || null });
  return adminGet(authz, admin, t.id);
}

async function listAssignableAdmins() {
  const rows = await users.findAll({
    where: { userTypeId: 1, deletedAt: null, status: { [Op.ne]: false } },
    attributes: ['id', 'firstName', 'lastName', 'email'],
    order: [['firstName', 'ASC']],
  });
  return rows.map((u) => ({ id: u.id, name: fullName(u) || u.email }));
}

/** Can this viewer open this attachment? (customer: own ticket + customer tab; shop: own ticket, shop tab + customer photos) */
async function attachmentFor(id) {
  const a = await supportTicketAttachment.findByPk(toId(id) || 0);
  if (!a) throw new NotFoundError('File not found');
  return a;
}

module.exports = {
  settings,
  windowCheck,
  pickItems,
  orderLines,
  reportableOrders,
  listCategories,
  filterCategoriesForStage,
  categoryJson,
  ownBooking,
  createCustomerTicket,
  createShopTicket,
  createAdminTicket,
  listCustomerTickets,
  getCustomerTicket,
  customerReply,
  listStaffCategories,
  driverOnOrder,
  staffSenderName,
  staffUnread,
  shopRecipientId,
  shopWhere,
  listShopTickets,
  getShopTicket,
  shopReply,
  adminList,
  adminQueueCounts,
  adminGet,
  adminMessage,
  adminSetStatus,
  adminAssign,
  adminSetPriority,
  adminSetCategory,
  adminClearManualReview,
  adminNoReplyNeeded,
  adminOverview,
  customerConfirm,
  shopConfirm,
  listAssignableAdmins,
  attachmentFor,
  maskEmail,
  fullName,
  QUEUES,
  // used by supportCompensationService
  adminTicketRow,
  logEvent,
  pushTo,
  emailCustomer,
  shopNameFor,
  shopNameForOwner,
};
