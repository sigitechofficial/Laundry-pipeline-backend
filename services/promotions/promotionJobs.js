'use strict';

/**
 * Background work for promotions:
 *  - scheduled → active when startDate is reached
 *  - active/scheduled/paused → expired when endDate has passed
 *  - campaigns: draft/active/paused → completed once their end day has passed (UK day)
 *  - release checkout reservations whose TTL expired (frees usage counters)
 *  - safety net for bookings: settle holds of paid/completed bookings, reverse
 *    promotions of fully refunded ones (bookingPromotionService.settleClosedBookings)
 * Safe to run on several instances: status updates are conditional and
 * releases lock each redemption row.
 */

const { Op } = require('sequelize');
const { promotion: Promotion, campaign: Campaign, promotionAuditLog: AuditLog } = require('../../models');
const { cleanupExpiredReservations } = require('./redemptionService');
const { campaignEndedEverywhere } = require('./campaignRules');

const DEFAULT_INTERVAL_MS = 60 * 1000;
let timer = null;

async function audit(ids, action, reason, entityType = 'promotion') {
  for (const entityId of ids) {
    try {
      await AuditLog.create({ entityType, entityId, action, actorType: 'system', reason });
    } catch (err) {
      console.error('[promotionJobs] audit write failed:', err.message);
    }
  }
}

async function transitionWhere(where, status, action, reason) {
  const rows = await Promotion.findAll({ where, attributes: ['id'] });
  if (!rows.length) return 0;
  const ids = rows.map((r) => r.id);
  const [count] = await Promotion.update({ status }, { where: { ...where, id: ids } });
  await audit(ids, action, reason);
  return count;
}

async function runPromotionLifecycle(now = new Date()) {
  const activated = await transitionWhere(
    { status: 'scheduled', startDate: { [Op.lte]: now }, [Op.or]: [{ endDate: null }, { endDate: { [Op.gte]: now } }] },
    'active', 'status_active', 'Start date reached'
  );
  const expired = await transitionWhere(
    { status: { [Op.in]: ['scheduled', 'active', 'paused'] }, endDate: { [Op.lt]: now } },
    'expired', 'status_expired', 'End date passed'
  );
  const campaignsCompleted = await completeEndedCampaigns(now);
  return { activated, expired, campaignsCompleted };
}

/**
 * A campaign whose end day is over in every active zone is completed, so its status says
 * what the engine already does (a campaign has no zone; each order is judged on its zone's day).
 */
async function completeEndedCampaigns(now = new Date()) {
  const where = { status: { [Op.in]: ['draft', 'active', 'paused'] }, endDate: { [Op.ne]: null } };
  const candidates = await Campaign.findAll({ where, attributes: ['id', 'endDate'] });
  if (!candidates.length) return 0;
  const { getOperationalTimeZones } = require('../../utils/countryTimeZone');
  const timeZones = await getOperationalTimeZones();
  const ids = candidates.filter((c) => campaignEndedEverywhere(c.endDate, now, timeZones)).map((c) => c.id);
  if (!ids.length) return 0;
  const [count] = await Campaign.update({ status: 'completed' }, { where: { ...where, id: ids } });
  await audit(ids, 'status_completed', 'End date passed', 'campaign');
  return count;
}

function startPromotionJobs() {
  if (timer) return;
  const intervalMs = Number(process.env.PROMOTION_JOB_INTERVAL_MS || DEFAULT_INTERVAL_MS);

  const run = async () => {
    try {
      const lifecycle = await runPromotionLifecycle();
      const cleanup = await cleanupExpiredReservations();
      const { settleClosedBookings } = require('./bookingPromotionService');
      const bookings = await settleClosedBookings();
      // Referral rewards a delivery hook missed (paid later) and rewards of refunded orders.
      const referrals = await require('../referrals/referralService').sweep();
      if (lifecycle.activated || lifecycle.expired || lifecycle.campaignsCompleted || cleanup.cleaned || bookings.settled || bookings.reversed || referrals.rewarded || referrals.reversed) {
        console.log(`[promotionJobs] activated=${lifecycle.activated} expired=${lifecycle.expired} campaignsCompleted=${lifecycle.campaignsCompleted} releasedReservations=${cleanup.cleaned} settled=${bookings.settled} reversed=${bookings.reversed} referralRewards=${referrals.rewarded} referralReversed=${referrals.reversed}`);
      }
    } catch (err) {
      console.error('[promotionJobs] failed:', err.message);
    }
  };

  setTimeout(run, 30 * 1000);
  timer = setInterval(run, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  console.log(`[promotionJobs] started intervalMs=${intervalMs}`);
}

module.exports = { startPromotionJobs, runPromotionLifecycle, completeEndedCampaigns };
