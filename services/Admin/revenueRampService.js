'use strict';

const { ValidationError } = require('../../middlewares/universalErrorHandler');
const {
  parseZoneIds,
  isPolicyActiveForZone,
  percentsForStep,
} = require('../../utils/revenueRamp');

const DISABLED = {
  enabled: false,
  applyToAllZones: true,
  zoneIds: [],
};

function shape(row) {
  const plain = typeof row?.get === 'function' ? row.get({ plain: true }) : row;
  return {
    enabled: Boolean(plain?.enabled),
    applyToAllZones: plain?.applyToAllZones !== false,
    zoneIds: parseZoneIds(plain?.zoneIds),
  };
}

async function policyModel() {
  const { revenueRampPolicy } = require('../../models');
  return revenueRampPolicy;
}

async function getSettings() {
  try {
    const revenueRampPolicy = await policyModel();
    let row = await revenueRampPolicy.findOne({ order: [['id', 'ASC']] });
    if (!row) {
      row = await revenueRampPolicy.create({
        enabled: false,
        applyToAllZones: true,
        zoneIds: '[]',
      });
    }
    return shape(row);
  } catch (err) {
    console.warn('[revenueRamp] settings unavailable:', err?.message || err);
    return { ...DISABLED };
  }
}

async function updateSettings(input) {
  const enabled = Boolean(input?.enabled);
  const applyToAllZones = input?.applyToAllZones !== false;
  const zoneIds = parseZoneIds(input?.zoneIds);
  if (enabled && !applyToAllZones && zoneIds.length === 0) {
    throw new ValidationError('Select at least one zone, or apply the ramp to all zones.');
  }

  const revenueRampPolicy = await policyModel();
  let row = await revenueRampPolicy.findOne({ order: [['id', 'ASC']] });
  const payload = {
    enabled,
    applyToAllZones,
    zoneIds: JSON.stringify(zoneIds),
  };
  if (!row) {
    row = await revenueRampPolicy.create(payload);
  } else {
    await row.update(payload);
  }
  return shape(row);
}

/**
 * A laundry shop created while the switch is on for its zone joins the ramp.
 * Shops that already exist stay on normal commission.
 */
async function markNewShopIfCovered(shopRow) {
  if (!shopRow?.id) return false;
  const type = shopRow.addressType;
  if (type && type !== 'LaundaryShopAddress') return false;
  try {
    const settings = await getSettings();
    if (!isPolicyActiveForZone(settings, shopRow.zoneId)) return false;
    const { addressDb } = require('../../models');
    await addressDb.update(
      { revenueRampEligible: true },
      { where: { id: shopRow.id } }
    );
    return true;
  } catch (err) {
    console.warn('[revenueRamp] could not mark new shop:', err?.message || err);
    return false;
  }
}

/**
 * Called inside the snapshot transaction. Increments the shop counter only
 * when this accept actually uses the ramp, so two devices cannot both take
 * step 1.
 */
async function claimSplit({ transaction, laundryShopId, zoneId, live }) {
  const normal = {
    agentCommissionPercent: Number(live?.agentCommissionPercent) || 0,
    platformCommissionPercent: Number(live?.platformCommissionPercent) || 0,
    revenueRampStep: null,
  };
  const settings = await getSettings();
  if (!isPolicyActiveForZone(settings, zoneId) || !laundryShopId) return normal;

  const { addressDb } = require('../../models');
  const shop = await addressDb.findByPk(laundryShopId, {
    transaction,
    lock: transaction.LOCK.UPDATE,
    attributes: ['id', 'revenueRampEligible', 'revenueRampOrdersTaken'],
  });
  if (!shop?.revenueRampEligible) return normal;

  const step = Number(shop.revenueRampOrdersTaken || 0) + 1;
  await shop.update({ revenueRampOrdersTaken: step }, { transaction });
  return percentsForStep(step, live);
}

/**
 * Shops on the new-shop ramp: how many of their three ramp orders are used, and which
 * orders used them. Order counts are never given back (a cancelled order keeps its step).
 */
async function listShops() {
  const models = require('../../models');
  const { addressDb, bussinessInformation, zone, booking, bookingStatus, sequelize } = models;
  const T = {
    address: addressDb.getTableName(),
    business: bussinessInformation.getTableName(),
    zone: zone.getTableName(),
    booking: booking.getTableName(),
    status: bookingStatus.getTableName(),
  };
  const [shops] = await sequelize.query(
    `SELECT a.id AS shopAddressId, a.zoneId, z.name AS zoneName,
            COALESCE(a.revenueRampOrdersTaken, 0) AS ordersTaken, a.createdAt,
            (SELECT bi.shopName FROM \`${T.business}\` bi
              WHERE bi.shopAddressId = a.id AND bi.deletedAt IS NULL
              ORDER BY bi.id ASC LIMIT 1) AS shopName,
            (SELECT bi.id FROM \`${T.business}\` bi
              WHERE bi.shopAddressId = a.id AND bi.deletedAt IS NULL
              ORDER BY bi.id ASC LIMIT 1) AS businessId
       FROM \`${T.address}\` a
       LEFT JOIN \`${T.zone}\` z ON z.id = a.zoneId
      WHERE a.revenueRampEligible = 1 AND a.deletedAt IS NULL
      ORDER BY a.createdAt DESC, a.id DESC
      LIMIT 500`
  );
  const ids = shops.map((s) => Number(s.shopAddressId));
  let orders = [];
  if (ids.length) {
    [orders] = await sequelize.query(
      `SELECT b.id AS bookingId, b.orderTrackId, b.laundryShopId, b.revenueRampStep AS step,
              b.bookingStatusId, st.title AS statusName, b.createdAt
         FROM \`${T.booking}\` b
         LEFT JOIN \`${T.status}\` st ON st.id = b.bookingStatusId
        WHERE b.laundryShopId IN (:ids) AND b.revenueRampStep IN (1, 2, 3)
          AND b.deletedAt IS NULL
        ORDER BY b.revenueRampStep ASC, b.id ASC`,
      { replacements: { ids } }
    );
  }
  const settings = await getSettings();
  return {
    enabled: Boolean(settings?.enabled),
    shops: shops.map((s) => {
      const taken = Math.max(0, Number(s.ordersTaken) || 0);
      return {
        shopAddressId: Number(s.shopAddressId),
        shopName: s.shopName || null,
        // For the admin shop page link (/shop-management/details/:id looks up this id first).
        shopId: s.businessId != null ? Number(s.businessId) : null,
        zoneId: s.zoneId != null ? Number(s.zoneId) : null,
        zoneName: s.zoneName || null,
        ordersTaken: Math.min(taken, 3),
        rampOrdersLeft: Math.max(0, 3 - taken),
        finished: taken >= 3,
        joinedAt: s.createdAt,
        orders: orders
          .filter((o) => Number(o.laundryShopId) === Number(s.shopAddressId))
          .map((o) => ({
            bookingId: Number(o.bookingId),
            orderTrackId: o.orderTrackId || null,
            step: Number(o.step),
            bookingStatusId: Number(o.bookingStatusId),
            statusName: o.statusName || null,
            createdAt: o.createdAt,
          })),
      };
    }),
  };
}

module.exports = {
  listShops,
  getSettings,
  updateSettings,
  markNewShopIfCovered,
  claimSplit,
};
