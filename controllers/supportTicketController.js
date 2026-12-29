'use strict';

/**
 * HTTP handlers for support tickets: customer app/website (/customer/support/...),
 * shop app (/agent/support/...), admin panel (/admin/supportTickets/...) and the public
 * routes (/support/...: website guest flow and signed photo links).
 */

const fs = require('fs');
const ResponseHelper = require('../utils/responseHelper');
const { ValidationError, NotFoundError } = require('../middlewares/universalErrorHandler');
const { resolveShopAgentId } = require('../utils/shopAgentContext');
const service = require('../services/support/supportTicketService');
const guest = require('../services/support/supportGuestService');
const files = require('../services/support/supportFiles');
const { users } = require('../models');

const uploadedOf = (req) => (Array.isArray(req.files) ? req.files : req.files?.photos || []);

/** Wrap a handler so photos saved by multer are removed when the request fails. */
function withUploads(handler) {
  return async (req, res, next) => {
    try {
      return await handler(req, res, next);
    } catch (err) {
      files.discard(uploadedOf(req));
      throw err;
    }
  };
}

async function adminActor(req) {
  const u = await users.findByPk(req.user.id, { attributes: ['id', 'firstName', 'lastName', 'email'] });
  return { id: req.user.id, name: service.fullName(u) || u?.email || 'Admin' };
}

const bool = (v) => v === true || v === 'true' || v === '1' || v === 1;

// ─── customer ───────────────────────────────────────────────────────────────

async function customerSetup(req, res) {
  const cfg = await service.settings();
  const bookingId = req.query.bookingId;
  let order = null;
  let lines = [];
  let categories;
  if (bookingId) {
    const b = await service.ownBooking(req.user.id, bookingId);
    const orders = await service.reportableOrders(req.user.id, { all: true, limit: 100 });
    order = orders.find((o) => o.bookingId === b.id) || null;
    categories = await service.listCategories({ audience: 'customer', bookingStage: order?.stage || null });
    lines = await service.orderLines(b.id);
  } else {
    categories = await service.listCategories({ audience: 'customer' });
  }
  return ResponseHelper.success(res, 'Support setup', {
    enabled: cfg.enabled,
    maxPhotos: cfg.maxPhotos,
    minDescription: 20,
    order,
    lines,
    categories,
  });
}

async function customerOrders(req, res) {
  const all = bool(req.query.all);
  const orders = await service.reportableOrders(req.user.id, { all, limit: all ? 100 : 30 });
  return ResponseHelper.success(res, 'Orders', { orders });
}

const customerCreate = withUploads(async (req, res) => {
  const result = await service.createCustomerTicket({
    customerId: req.user.id,
    source: req.body.source === 'website' ? 'website' : 'app',
    categoryCode: req.body.categoryCode,
    bookingId: req.body.bookingId || null,
    description: req.body.description,
    items: guest.parseItems(req.body.items),
    contactPreference: req.body.contactPreference,
    contactTime: req.body.contactTime,
    appVersion: req.body.appVersion,
    deviceInfo: req.body.deviceInfo,
    uploaded: uploadedOf(req),
  });
  return ResponseHelper.success(
    res,
    result.duplicate ? 'Added to your open ticket' : 'Ticket created',
    result,
    result.duplicate ? 200 : 201
  );
});

async function customerList(req, res) {
  const data = await service.listCustomerTickets(req.user.id, req.query);
  return ResponseHelper.success(res, 'Tickets', data);
}

async function customerGet(req, res) {
  const data = await service.getCustomerTicket(req.user.id, req.params.ticketId);
  return ResponseHelper.success(res, 'Ticket', data);
}

const customerReply = withUploads(async (req, res) => {
  const data = await service.customerReply(req.user.id, req.params.ticketId, { body: req.body.body, uploaded: uploadedOf(req) });
  return ResponseHelper.success(res, 'Message sent', data);
});

async function customerConfirm(req, res) {
  const data = await service.customerConfirm(req.user.id, req.params.ticketId, req.body || {});
  return ResponseHelper.success(res, 'Thanks for telling us', data);
}

// ─── shop ───────────────────────────────────────────────────────────────────

/** The signed-in shop person (role from requireShopStaff) and the shop they act for. */
async function viewerOf(req) {
  const shopUserId = req.shopAgentId ?? resolveShopAgentId(req.user);
  if (!shopUserId) throw new ValidationError('Unable to resolve shop');
  const me = await users.findByPk(req.user.id, { attributes: ['id', 'firstName', 'lastName'] });
  return {
    id: Number(req.user.id),
    role: req.shopStaffRole || 'driver', // the least access when the role is unknown
    shopUserId: Number(shopUserId),
    firstName: me?.firstName || null,
    lastName: me?.lastName || null,
  };
}

async function shopCategories(req, res) {
  const cfg = await service.settings();
  const viewer = await viewerOf(req);
  const categories = await service.listStaffCategories(viewer.role);
  return ResponseHelper.success(res, 'Shop issue types', { enabled: cfg.enabled, maxPhotos: cfg.maxPhotos, replyHours: cfg.shopReplyHours, categories });
}

async function shopList(req, res) {
  const data = await service.listShopTickets(await viewerOf(req), req.query);
  return ResponseHelper.success(res, 'Issues', data);
}

async function shopGet(req, res) {
  const data = await service.getShopTicket(await viewerOf(req), req.params.ticketId);
  return ResponseHelper.success(res, 'Issue', data);
}

const shopCreate = withUploads(async (req, res) => {
  const data = await service.createShopTicket({
    viewer: await viewerOf(req),
    categoryCode: req.body.categoryCode,
    bookingId: req.body.bookingId || null,
    description: req.body.description,
    appVersion: req.body.appVersion,
    deviceInfo: req.body.deviceInfo,
    uploaded: uploadedOf(req),
  });
  return ResponseHelper.success(res, 'Issue sent to support', data, 201);
});

const shopReply = withUploads(async (req, res) => {
  const data = await service.shopReply(await viewerOf(req), req.params.ticketId, { body: req.body.body, uploaded: uploadedOf(req) });
  return ResponseHelper.success(res, 'Reply sent', data);
});

async function shopConfirm(req, res) {
  const data = await service.shopConfirm(await viewerOf(req), req.params.ticketId, req.body || {});
  return ResponseHelper.success(res, 'Thanks for telling us', data);
}

// ─── admin ──────────────────────────────────────────────────────────────────

async function adminOverview(req, res) {
  const data = await service.adminOverview({ authz: req.adminAuthz || {}, days: req.query.days });
  return ResponseHelper.success(res, 'Support overview', data);
}

async function adminNoReplyNeeded(req, res) {
  const data = await service.adminNoReplyNeeded(req.adminAuthz || {}, await adminActor(req), req.params.ticketId);
  return ResponseHelper.success(res, 'No reply needed', data);
}


async function adminList(req, res) {
  const data = await service.adminList({ authz: req.adminAuthz || {}, adminId: req.user.id, ...req.query });
  return ResponseHelper.success(res, 'Tickets', data);
}

async function adminMeta(req, res) {
  const [customerCategories, shopCategories, admins, cfg] = await Promise.all([
    service.listCategories({ audience: 'customer', includeInactive: true }),
    service.listCategories({ audience: 'shop', includeInactive: true }),
    service.listAssignableAdmins(),
    service.settings(),
  ]);
  const catalog = require('../services/support/supportCatalog');
  return ResponseHelper.success(res, 'Support meta', {
    categories: { customer: customerCategories, shop: shopCategories },
    admins,
    statuses: Object.entries(catalog.STATUS_LABELS).map(([value, label]) => ({ value, label })),
    priorities: catalog.PRIORITIES.map((value) => ({ value, label: catalog.PRIORITY_LABELS[value] })),
    sources: catalog.SOURCES.map((value) => ({ value, label: catalog.SOURCE_LABELS[value] })),
    queues: service.QUEUES,
    replyTemplates: catalog.REPLY_TEMPLATES,
    safetyCodes: catalog.SAFETY_CODES,
    staffRoles: Object.entries(catalog.STAFF_ROLE_LABELS).map(([value, label]) => ({ value, label })),
    settings: cfg,
  });
}

async function adminGet(req, res) {
  const data = await service.adminGet(req.adminAuthz || {}, await adminActor(req), req.params.ticketId);
  return ResponseHelper.success(res, 'Ticket', data);
}

const adminMessage = withUploads(async (req, res) => {
  const data = await service.adminMessage(req.adminAuthz || {}, await adminActor(req), req.params.ticketId, {
    channel: req.body.channel,
    body: req.body.body,
    askShop: bool(req.body.askShop),
    waitForCustomer: bool(req.body.waitForCustomer),
    uploaded: uploadedOf(req),
  });
  return ResponseHelper.success(res, 'Message sent', data);
});

async function adminStatus(req, res) {
  const data = await service.adminSetStatus(req.adminAuthz || {}, await adminActor(req), req.params.ticketId, req.body || {});
  return ResponseHelper.success(res, 'Status updated', data);
}

async function adminAssign(req, res) {
  const data = await service.adminAssign(req.adminAuthz || {}, await adminActor(req), req.params.ticketId, req.body || {});
  return ResponseHelper.success(res, 'Assignee updated', data);
}

async function adminPriority(req, res) {
  const data = await service.adminSetPriority(req.adminAuthz || {}, await adminActor(req), req.params.ticketId, req.body || {});
  return ResponseHelper.success(res, 'Priority updated', data);
}

async function adminCategory(req, res) {
  const data = await service.adminSetCategory(req.adminAuthz || {}, await adminActor(req), req.params.ticketId, req.body || {});
  return ResponseHelper.success(res, 'Problem type updated', data);
}

async function adminManualReview(req, res) {
  const data = await service.adminClearManualReview(req.adminAuthz || {}, await adminActor(req), req.params.ticketId, req.body || {});
  return ResponseHelper.success(res, 'Manual review cleared', data);
}

async function adminCreate(req, res) {
  const b = req.body || {};
  const t = await service.createAdminTicket({
    admin: await adminActor(req),
    source: b.source,
    customerId: b.customerId,
    bookingId: b.bookingId,
    categoryCode: b.categoryCode,
    description: b.description,
    priority: b.priority,
    notifyCustomer: b.notifyCustomer !== false && b.notifyCustomer !== 'false',
  });
  const data = await service.adminGet(req.adminAuthz || {}, await adminActor(req), t.id);
  return ResponseHelper.success(res, 'Ticket created', data, 201);
}

// ─── admin: compensation on a ticket ────────────────────────────────────────

const compensation = () => require('../services/support/supportCompensationService');

async function adminCompensations(req, res) {
  const t = await service.adminTicketRow(req.adminAuthz || {}, req.params.ticketId);
  const data = await compensation().forTicket(t);
  return ResponseHelper.success(res, 'Compensation', data);
}

async function adminCompensationOptions(req, res) {
  const data = await compensation().options(req.adminAuthz || {}, req.params.ticketId);
  return ResponseHelper.success(res, 'Compensation options', data);
}

async function adminCompensationPreview(req, res) {
  const data = await compensation().preview(req.adminAuthz || {}, req.params.ticketId, req.body || {});
  return ResponseHelper.success(res, 'Compensation preview', data);
}

/** POST — Idempotency-Key header (or body.requestId) makes a double click / retry safe. */
async function adminCompensationGive(req, res) {
  const key = req.get('Idempotency-Key') || req.body?.requestId || null;
  const admin = await adminActor(req);
  const result = await compensation().give(req.adminAuthz || {}, admin, req.params.ticketId, req.body || {}, key);
  const ticket = await service.adminGet(req.adminAuthz || {}, admin, req.params.ticketId);
  return ResponseHelper.success(
    res,
    result.replay ? 'Already given (repeat request)' : 'Compensation given',
    { ...result, ticket },
    result.replay ? 200 : 201
  );
}

async function adminCustomerOrders(req, res) {
  const orders = await service.reportableOrders(Number(req.params.customerId), { all: true, limit: 50 });
  return ResponseHelper.success(res, 'Orders', { orders });
}

async function adminCustomerSearch(req, res) {
  const { Op, literal } = require('sequelize');
  const models = require('../models');
  const term = String(req.query.q || '').trim().replace(/[%_]/g, '').slice(0, 60);
  if (term.length < 2) return ResponseHelper.success(res, 'Customers', { customers: [] });
  const like = `%${term}%`;
  // Zone staff find the customers of their zone, as in the customer list.
  const zoneSql = require('../utils/adminListFilters').customerZoneExistsSql(req.scopedZoneId);
  const rows = await users.findAll({
    where: {
      userTypeId: 2,
      ...(zoneSql ? { [Op.and]: [literal(zoneSql)] } : {}),
      [Op.or]: [
        { firstName: { [Op.like]: like } },
        { lastName: { [Op.like]: like } },
        { email: { [Op.like]: like } },
        { phoneNum: { [Op.like]: like } },
        literal(`CONCAT(firstName, ' ', lastName) LIKE ${models.sequelize.escape(like)}`),
      ],
    },
    attributes: ['id', 'firstName', 'lastName', 'email', 'phoneNum', 'countryCode'],
    limit: 20,
    order: [['id', 'DESC']],
  });
  return ResponseHelper.success(res, 'Customers', {
    customers: rows.map((u) => ({ id: u.id, name: service.fullName(u), email: u.email, phone: u.phoneNum ? `${u.countryCode || ''}${u.phoneNum}` : null })),
  });
}

// ─── public: guest website flow and signed photo links ─────────────────────

async function guestStart(req, res) {
  const data = await guest.start({ orderNumber: req.body.orderNumber, postcodeOrEmail: req.body.postcodeOrEmail, ip: req.ip });
  return ResponseHelper.success(res, 'Code sent', data);
}

async function guestVerify(req, res) {
  const data = await guest.verifyCode({ challengeId: req.body.challengeId, code: req.body.code });
  return ResponseHelper.success(res, 'Verified', data);
}

async function guestContext(req, res) {
  const cfg = await service.settings();
  const data = await guest.context(req.supportGuest);
  return ResponseHelper.success(res, 'Support setup', { ...data, maxPhotos: cfg.maxPhotos, minDescription: 20 });
}

const guestCreate = withUploads(async (req, res) => {
  const result = await guest.createTicket(req.supportGuest, req.body || {}, uploadedOf(req), req.ip);
  return ResponseHelper.success(res, result.duplicate ? 'Added to your open ticket' : 'Ticket created', result, result.duplicate ? 200 : 201);
});

async function guestGet(req, res) {
  const data = await guest.guestTicket(req.supportGuest, req.params.ticketId);
  return ResponseHelper.success(res, 'Ticket', data);
}

const guestReply = withUploads(async (req, res) => {
  const data = await guest.guestReply(req.supportGuest, req.params.ticketId, req.body || {}, uploadedOf(req));
  return ResponseHelper.success(res, 'Message sent', data);
});

async function file(req, res) {
  const id = Number(req.params.id);
  if (!files.verifySignature(id, req.query.e, req.query.s)) {
    throw new NotFoundError('This link has expired. Open the ticket again to see the photo.');
  }
  const a = await service.attachmentFor(id);
  const p = files.storedPath(a.storedName);
  if (!fs.existsSync(p)) throw new NotFoundError('File not found');
  res.setHeader('Content-Type', a.mimeType && a.mimeType.startsWith('image/') ? a.mimeType : files.mimeFor(a.storedName));
  res.setHeader('Cache-Control', 'private, max-age=600');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  return fs.createReadStream(p).pipe(res);
}

module.exports = {
  customerSetup,
  customerOrders,
  customerCreate,
  customerList,
  customerGet,
  customerReply,
  customerConfirm,
  shopConfirm,
  adminOverview,
  adminNoReplyNeeded,
  shopCategories,
  shopList,
  shopGet,
  shopCreate,
  shopReply,
  adminList,
  adminMeta,
  adminGet,
  adminMessage,
  adminStatus,
  adminAssign,
  adminPriority,
  adminCategory,
  adminManualReview,
  adminCreate,
  adminCustomerOrders,
  adminCustomerSearch,
  adminCompensations,
  adminCompensationOptions,
  adminCompensationPreview,
  adminCompensationGive,
  guestStart,
  guestVerify,
  guestContext,
  guestCreate,
  guestGet,
  guestReply,
  file,
};
