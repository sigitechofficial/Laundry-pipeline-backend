'use strict';

const { ForbiddenError, ValidationError } = require('../../middlewares/universalErrorHandler');
const { restrictedZoneOf } = require('../../services/Admin/promotionAdminService');
const fees = require('../../services/outstandingFeeService');

const STATUSES = ['open', 'collected', 'waived'];
const TYPES = ['cancellation', 'no_show', 'reschedule', 'storage'];

const storage = require('../../services/storageFeeService');

module.exports = {
  /** GET /admin/storageFeePolicies — storage fee rules per zone (+ defaults, limits, zones). */
  async storagePolicies(req, res) {
    res.json({ success: true, data: await storage.listPolicies() });
  },

  /** PUT /admin/storageFeePolicies — create / replace one zone's rules (zoneId null = default). */
  async saveStoragePolicy(req, res) {
    if (restrictedZoneOf(req.adminAuthz || null) != null) {
      throw new ForbiddenError('Only platform admins can change storage fee rules');
    }
    const data = await storage.upsertPolicy({ ...(req.body || {}), adminId: req.user?.id || null });
    res.json({ success: true, message: 'Storage fee rules saved. They apply to orders booked from now on.', data });
  },

  /** DELETE /admin/storageFeePolicies/:id — the zone falls back to the default rules. */
  async deleteStoragePolicy(req, res) {
    if (restrictedZoneOf(req.adminAuthz || null) != null) {
      throw new ForbiddenError('Only platform admins can change storage fee rules');
    }
    const ok = await storage.deletePolicy(req.params.id);
    if (!ok) throw new ValidationError('Storage fee rules not found');
    res.json({ success: true, message: 'Removed. This zone now follows the default rules.' });
  },

  /**
   * GET /admin/outstandingFees?status=&feeType=&customerId=&shopId=&search=&page=&limit=
   * Every customer unpaid fee: who owes it, why, which order/shop it came from, where it was
   * collected, who owes whom.
   */
  async list(req, res) {
    const q = req.query || {};
    if (q.status && !STATUSES.includes(q.status)) throw new ValidationError('Unknown status');
    if (q.feeType && !TYPES.includes(q.feeType)) throw new ValidationError('Unknown fee type');
    const data = await fees.adminList({
      status: q.status || undefined,
      feeType: q.feeType || undefined,
      customerId: q.customerId || undefined,
      shopId: q.shopId || undefined,
      search: q.search || undefined,
      zoneId: req.scopedZoneId || undefined,
      page: q.page,
      limit: q.limit,
      exportAll: String(q.export || '') === '1',
    });
    res.json({ success: true, data });
  },

  /** GET /admin/outstandingFees/:id/events — the fee's full history. */
  async events(req, res) {
    res.json({ success: true, data: await fees.feeEvents(Number(req.params.id)) });
  },

  /** POST /admin/outstandingFees/:id/waive { reason } — platform admins only. */
  async waive(req, res) {
    if (restrictedZoneOf(req.adminAuthz || null) != null) {
      throw new ForbiddenError('Only platform admins can waive a customer fee');
    }
    const fee = await fees.waiveFee(Number(req.params.id), { adminId: req.user?.id, reason: req.body?.reason });
    res.json({ success: true, message: 'Fee waived', data: fee });
  },

  /** GET /admin/outstandingFees/customer/:customerId — one customer's summary + list. */
  async customer(req, res) {
    const id = Number(req.params.customerId);
    const [summary, list] = await Promise.all([
      fees.getCustomerSummary(id),
      fees.adminList({ customerId: id, zoneId: req.scopedZoneId || undefined, page: req.query?.page, limit: req.query?.limit || 50 }),
    ]);
    res.json({ success: true, data: { summary, ...list } });
  },

  /** POST /admin/outstandingFees/backfill — record unpaid fees from before this feature (idempotent). */
  async backfill(req, res) {
    if (restrictedZoneOf(req.adminAuthz || null) != null) {
      throw new ForbiddenError('Only platform admins can run this');
    }
    res.json({ success: true, data: await fees.backfill() });
  },
};
