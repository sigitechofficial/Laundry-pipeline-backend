"use strict";

/**
 * What admin (the platform) earned, per shop and per order.
 * Admin earning on an order = platform commission + service fee + card minimum order
 * top-up (the minimum paid at booking above the laundry). Same money rules as the shop
 * Revenue tab (services/Admin/shopRevenueService.js): collected orders only, refunds taken
 * off the bill subtracted, on-hold "returned uncleaned" refunds not counted twice.
 */

const models = require("../../models");
const { ValidationError } = require("../../middlewares/universalErrorHandler");
const { COLLECTED_SQL } = require("../../constants/bookingStatusIds");
const { zoneCurrency } = require("../../utils/zoneCurrency");
const {
  parsePeriodQuery,
  buildPeriodRange,
  sqlDateTime,
  money,
} = require("./shopRevenuePeriod");
const shopRevenueService = require("./shopRevenueService");

const { REFUND_JOIN, KEPT_MINIMUM, NET_GROSS, STILL_COLLECTED, SHOP_NET_EXPR } =
  shopRevenueService.sql;

function periodFilters(rawQuery) {
  const filters = parsePeriodQuery(rawQuery);
  if (filters.period === "custom" && (!filters.startDate || !filters.endDate)) {
    throw new ValidationError("Custom range needs startDate and endDate (YYYY-MM-DD)");
  }
  const range = buildPeriodRange(filters.period, filters.startDate, filters.endDate);
  return { filters, range };
}

function rampLabel(step) {
  if (step === 1) return "New shop · order 1 · 100% admin";
  if (step === 2) return "New shop · order 2 · 50 / 50";
  if (step === 3) return "New shop · order 3 · 100% shop";
  return null;
}

/** Per shop, for the date range: orders, what customers paid, shop share, admin earning. */
async function listByShop(rawQuery = {}, { zoneId = null } = {}) {
  const { filters, range } = periodFilters(rawQuery);
  const { addressDb, bussinessInformation, zone, booking, billingDetails, sequelize } = models;
  const replacements = {};
  let dateSql = "1=1";
  if (range) {
    replacements.start = sqlDateTime(range.start);
    replacements.end = sqlDateTime(range.end);
    dateSql = "b.collectionDate BETWEEN :start AND :end";
  }
  let zoneSql = "1=1";
  const zone_ = Number(zoneId);
  if (Number.isInteger(zone_) && zone_ > 0) {
    replacements.zoneId = zone_;
    zoneSql = "a.zoneId = :zoneId";
  }
  const STILL = STILL_COLLECTED;
  const [rows] = await sequelize.query(
    `
    SELECT
      b.laundryShopId AS shopAddressId,
      MAX(a.zoneId) AS zoneId,
      MAX(z.name) AS zoneName,
      MAX(a.revenueRampEligible) AS rampEligible,
      MAX(COALESCE(a.revenueRampOrdersTaken, 0)) AS rampOrdersTaken,
      COUNT(DISTINCT CASE WHEN ${STILL} THEN b.id END) AS orders,
      COALESCE(SUM(CASE WHEN ${STILL} THEN ${NET_GROSS} ELSE 0 END), 0) AS customerPaid,
      COALESCE(SUM(${SHOP_NET_EXPR}), 0) AS shopNet,
      COALESCE(SUM(CASE WHEN ${STILL} THEN bd.zoneAdminCommission ELSE 0 END), 0) AS commission,
      COALESCE(SUM(CASE WHEN ${STILL} THEN bd.serviceCharge ELSE 0 END), 0) AS serviceFee,
      COALESCE(SUM(CASE WHEN ${STILL} THEN ${KEPT_MINIMUM} ELSE 0 END), 0) AS minimumTopUp,
      COUNT(DISTINCT CASE WHEN ${STILL} AND b.revenueRampStep IN (1, 2, 3) THEN b.id END) AS rampOrders
    FROM \`${booking.getTableName()}\` b
    INNER JOIN \`${addressDb.getTableName()}\` a ON a.id = b.laundryShopId
    LEFT JOIN \`${zone.getTableName()}\` z ON z.id = a.zoneId
    LEFT JOIN \`${billingDetails.getTableName()}\` bd ON bd.bookingId = b.id
    ${REFUND_JOIN}
    WHERE b.deletedAt IS NULL
      AND b.bookingStatusId IN (${COLLECTED_SQL})
      AND ${dateSql}
      AND ${zoneSql}
    GROUP BY b.laundryShopId
    `,
    { replacements }
  );

  const ids = rows.map((r) => Number(r.shopAddressId)).filter(Boolean);
  const names = new Map();
  if (ids.length) {
    const infos = await bussinessInformation.findAll({
      where: { shopAddressId: ids },
      attributes: ["id", "shopAddressId", "shopName"],
      order: [["id", "ASC"]],
      raw: true,
    });
    for (const info of infos) {
      const key = Number(info.shopAddressId);
      if (!names.has(key)) names.set(key, { businessInfoId: info.id, shopName: info.shopName });
    }
  }

  const shops = rows
    .map((r) => {
      const commission = money(r.commission);
      const serviceFee = money(r.serviceFee);
      const minimumTopUp = money(r.minimumTopUp);
      const info = names.get(Number(r.shopAddressId)) || {};
      return {
        shopAddressId: Number(r.shopAddressId),
        businessInfoId: info.businessInfoId || null,
        shopName: info.shopName || null,
        zoneId: r.zoneId != null ? Number(r.zoneId) : null,
        zoneName: r.zoneName || null,
        orders: Number(r.orders || 0),
        customerPaid: money(r.customerPaid),
        shopNet: money(r.shopNet),
        commission,
        serviceFee,
        minimumTopUp,
        adminTotal: money(commission + serviceFee + minimumTopUp),
        rampOrders: Number(r.rampOrders || 0),
        onRamp: Number(r.rampEligible) === 1,
        rampOrdersTaken: Math.min(3, Number(r.rampOrdersTaken || 0)),
      };
    })
    .filter((s) => s.orders > 0)
    .sort((x, y) => y.adminTotal - x.adminTotal || y.orders - x.orders);

  const sum = (key) => money(shops.reduce((t, s) => t + s[key], 0));
  const { currencyCode, currencySymbol } = await zoneCurrency(
    Number.isInteger(zone_) && zone_ > 0 ? zone_ : shops[0]?.zoneId ?? null
  ).catch(() => ({ currencyCode: "GBP", currencySymbol: "£" }));

  return {
    period: filters.period,
    range: range ? { start: range.start, end: range.end } : null,
    currency: currencyCode,
    currencySymbol,
    totals: {
      shops: shops.length,
      orders: shops.reduce((t, s) => t + s.orders, 0),
      customerPaid: sum("customerPaid"),
      shopNet: sum("shopNet"),
      commission: sum("commission"),
      serviceFee: sum("serviceFee"),
      minimumTopUp: sum("minimumTopUp"),
      adminTotal: sum("adminTotal"),
      rampOrders: shops.reduce((t, s) => t + s.rampOrders, 0),
    },
    shops,
  };
}

/** One shop: what admin earned on each order in the range (with ramp badges). */
async function forShop(shopId, rawQuery = {}) {
  const { filters, range } = periodFilters(rawQuery);
  const shop = await shopRevenueService.resolveShop(shopId);
  const [totals, orders] = await Promise.all([
    shopRevenueService.loadPeriodTotals(shop.addressId, range),
    shopRevenueService.loadOrders(shop.addressId, range, filters.page, filters.limit),
  ]);
  return {
    shop: {
      businessInfoId: shop.businessInfoId,
      shopAddressId: shop.addressId,
      shopName: shop.shopName,
    },
    period: filters.period,
    currency: shop.currencyCode || shop.currency || null,
    currencySymbol: shop.currencySymbol || null,
    totals: {
      orders: totals.ordersCompleted,
      customerPaid: totals.grossRevenue,
      shopNet: totals.shopNet,
      commission: totals.platformCommission,
      serviceFee: totals.serviceCharge,
      minimumTopUp: totals.minimumTopUp,
      adminTotal: totals.platformTake,
    },
    orders: orders.rows.map((o) => ({
      id: o.id,
      orderTrackId: o.orderTrackId,
      collectionDate: o.collectionDate,
      status: o.status,
      statusId: o.statusId,
      isFullyRefunded: o.isFullyRefunded,
      customer: o.customer,
      paymentType: o.paymentType,
      customerPaid: o.gross,
      shopNet: o.shopNet,
      commission: o.platformCommission,
      serviceFee: o.serviceCharge,
      minimumTopUp: o.minimumTopUp || 0,
      adminTotal: o.platformTake,
      revenueRampStep: o.revenueRampStep || null,
      rampLabel: rampLabel(o.revenueRampStep),
    })),
    pagination: orders.pagination,
  };
}

module.exports = { listByShop, forShop, rampLabel };
