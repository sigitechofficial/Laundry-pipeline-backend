"use strict";

/**
 * What admin (the platform) earned, per shop and per order.
 * Admin earning on an order = platform commission + service fee + card minimum order
 * top-up (the minimum paid at booking above the laundry). Same money rules as the shop
 * Revenue tab (services/Admin/shopRevenueService.js): collected orders only, refunds taken
 * off the bill subtracted, on-hold "returned uncleaned" refunds not counted twice.
 *
 * Stripe's fee on card payments is paid by the shop out of its earning on the order and by
 * the platform for the rest (services/payments/stripeFeeShopShare.js). stripeFee here is the
 * PLATFORM's part: adminTotal is before it, adminNet after it. stripeFeeShop is the shop's
 * part and shopNet is before it. Orders that earned nothing (cancelled, fully refunded) cost a Stripe fee too;
 * totals.stripeFeesOther is that part, so totals.adminNet is what admin really keeps.
 */

const models = require("../../models");
const { ValidationError } = require("../../middlewares/universalErrorHandler");
const { Op } = require("sequelize");
const { COLLECTED, COLLECTED_SQL } = require("../../constants/bookingStatusIds");
const COLLECTED_IDS = COLLECTED;
const { zoneCurrency } = require("../../utils/zoneCurrency");
const {
  parsePeriodQuery,
  buildPeriodRange,
  sqlDateTime,
  money,
} = require("./shopRevenuePeriod");
const shopRevenueService = require("./shopRevenueService");

const { REFUND_JOIN, SERVICE_FEE, MINIMUM_KEPT, NET_GROSS, STILL_COLLECTED, SHOP_NET_EXPR } =
  shopRevenueService.sql;
const { splitByBooking } = require("../payments/stripeFeeService");

/** Per order: fee = the platform's part, shopFee = what the shop paid. */
const STRIPE_FEE_JOIN = `LEFT JOIN (
      SELECT f.bookingId, f.fee - COALESCE(p.paid, 0) AS fee, COALESCE(p.paid, 0) AS shopFee
      FROM (SELECT bookingId, SUM(fee) AS fee FROM \`${models.stripeFee.getTableName()}\` GROUP BY bookingId) f
      LEFT JOIN (
        SELECT bookingId, SUM(CASE WHEN type = 'debit' THEN amount ELSE -amount END) AS paid
        FROM \`${models.wallet.getTableName()}\`
        WHERE referenceType IN ('stripe_fee', 'stripe_fee_returned') AND status = 'completed' AND deletedAt IS NULL
        GROUP BY bookingId
      ) p ON p.bookingId = f.bookingId
    ) sf ON sf.bookingId = b.id`;

/** Stripe fees of every order in the range, whatever its status, by who paid them. */
async function stripeFeesInRange({ range, shopAddressId = null, zoneId = null }) {
  const { booking, sequelize } = models;
  const where = ["b.deletedAt IS NULL"];
  const replacements = {};
  if (range) {
    where.push("b.collectionDate BETWEEN :start AND :end");
    replacements.start = sqlDateTime(range.start);
    replacements.end = sqlDateTime(range.end);
  }
  if (shopAddressId) {
    where.push("b.laundryShopId = :shopAddressId");
    replacements.shopAddressId = shopAddressId;
  }
  if (zoneId) {
    where.push("b.zoneId = :zoneId");
    replacements.zoneId = zoneId;
  }
  const [[row]] = await sequelize.query(
    `SELECT COALESCE(SUM(sf.fee), 0) AS fee, COALESCE(SUM(sf.shopFee), 0) AS shopFee
     FROM \`${booking.getTableName()}\` b
     ${STRIPE_FEE_JOIN.replace("LEFT JOIN (", "INNER JOIN (")}
     WHERE ${where.join(" AND ")}`,
    { replacements }
  );
  return { platform: money(row?.fee), shop: money(row?.shopFee) };
}

/** Totals block: fees of the listed orders, fees of the others, and what admin keeps. */
function feeTotals({ adminTotal, listed, all }) {
  const other = money(Math.max(0, all.platform - listed));
  return {
    stripeFees: money(listed + other),
    stripeFeesOther: other,
    stripeFeesShop: all.shop,
    adminNet: money(adminTotal - listed - other),
  };
}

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
  const search = searchText(rawQuery);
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
      COALESCE(SUM(CASE WHEN ${STILL} THEN ${SERVICE_FEE} ELSE 0 END), 0) AS serviceFee,
      COALESCE(SUM(CASE WHEN ${STILL} THEN ${MINIMUM_KEPT} ELSE 0 END), 0) AS minimumTopUp,
      COALESCE(SUM(CASE WHEN ${STILL} THEN COALESCE(sf.fee, 0) ELSE 0 END), 0) AS stripeFee,
      COALESCE(SUM(CASE WHEN ${STILL} THEN COALESCE(sf.shopFee, 0) ELSE 0 END), 0) AS stripeFeeShop,
      COUNT(DISTINCT CASE WHEN ${STILL} AND b.revenueRampStep IN (1, 2, 3) THEN b.id END) AS rampOrders
    FROM \`${booking.getTableName()}\` b
    INNER JOIN \`${addressDb.getTableName()}\` a ON a.id = b.laundryShopId
    LEFT JOIN \`${zone.getTableName()}\` z ON z.id = a.zoneId
    LEFT JOIN \`${billingDetails.getTableName()}\` bd ON bd.bookingId = b.id
    ${REFUND_JOIN}
    ${STRIPE_FEE_JOIN}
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
        stripeFee: money(r.stripeFee),
        stripeFeeShop: money(r.stripeFeeShop),
        adminNet: money(commission + serviceFee + minimumTopUp - money(r.stripeFee)),
        rampOrders: Number(r.rampOrders || 0),
        onRamp: Number(r.rampEligible) === 1,
        rampOrdersTaken: Math.min(3, Number(r.rampOrdersTaken || 0)),
      };
    })
    .filter((s) => s.orders > 0)
    .sort((x, y) => y.adminTotal - x.adminTotal || y.orders - x.orders);

  const sum = (key) => money(shops.reduce((t, s) => t + s[key], 0));
  const allStripeFees = await stripeFeesInRange({
    range,
    zoneId: Number.isInteger(zone_) && zone_ > 0 ? zone_ : null,
  });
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
      ...feeTotals({ adminTotal: sum("adminTotal"), listed: sum("stripeFee"), all: allStripeFees }),
      rampOrders: shops.reduce((t, s) => t + s.rampOrders, 0),
    },
    shops,
    search,
    // Order-number search across all shops and dates (null when not searching).
    orders: search ? await searchOrders(search, { zoneId }) : null,
  };
}

/** Per-order admin earning row, from a shopRevenueService.loadOrders row. */
function orderRow(o, fees = null) {
  const stripeFee = fees?.platform || 0;
  return {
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
    stripeFee,
    stripeFeeShop: fees?.shop || 0,
    adminNet: money(o.platformTake - stripeFee),
    revenueRampStep: o.revenueRampStep || null,
    rampLabel: rampLabel(o.revenueRampStep),
  };
}

/** The platform's part of the Stripe fees of one shop's collected orders in the range (the orders the totals count). */
async function collectedStripeFees(shopAddressId, range) {
  const { booking, billingDetails, sequelize } = models;
  const replacements = { shopAddressId };
  let dateSql = "1=1";
  if (range) {
    replacements.start = sqlDateTime(range.start);
    replacements.end = sqlDateTime(range.end);
    dateSql = "b.collectionDate BETWEEN :start AND :end";
  }
  const [[row]] = await sequelize.query(
    `SELECT COALESCE(SUM(CASE WHEN ${STILL_COLLECTED} THEN COALESCE(sf.fee, 0) ELSE 0 END), 0) AS fee
     FROM \`${booking.getTableName()}\` b
     LEFT JOIN \`${billingDetails.getTableName()}\` bd ON bd.bookingId = b.id
     ${REFUND_JOIN}
     ${STRIPE_FEE_JOIN}
     WHERE b.laundryShopId = :shopAddressId AND b.deletedAt IS NULL
       AND b.bookingStatusId IN (${COLLECTED_SQL}) AND ${dateSql}`,
    { replacements }
  );
  return money(row?.fee);
}

function searchText(rawQuery) {
  const text = String(rawQuery?.search ?? "").trim();
  return text ? text.slice(0, 40) : null;
}

/**
 * Collected orders whose order number matches, across all shops and all dates
 * (optionally one zone), with the shop they belong to. At most 50.
 */
async function searchOrders(search, { zoneId = null } = {}) {
  const { booking, addressDb, bussinessInformation } = models;
  const where = shopRevenueService.orderSearchWhere(search);
  if (!where) return [];
  const hits = await booking.findAll({
    where: { ...where, bookingStatusId: { [Op.in]: COLLECTED_IDS } },
    attributes: ["id", "laundryShopId"],
    order: [["id", "DESC"]],
    limit: 50,
    raw: true,
  });
  const shopIds = [...new Set(hits.map((h) => Number(h.laundryShopId)).filter(Boolean))];
  if (!shopIds.length) return [];
  const [addresses, infos] = await Promise.all([
    addressDb.findAll({ where: { id: shopIds }, attributes: ["id", "zoneId"], raw: true }),
    bussinessInformation.findAll({
      where: { shopAddressId: shopIds },
      attributes: ["id", "shopAddressId", "shopName"],
      order: [["id", "ASC"]],
      raw: true,
    }),
  ]);
  const zoneOf = new Map(addresses.map((a) => [Number(a.id), a.zoneId != null ? Number(a.zoneId) : null]));
  const infoOf = new Map();
  for (const info of infos) {
    const key = Number(info.shopAddressId);
    if (!infoOf.has(key)) infoOf.set(key, info);
  }
  const zone_ = Number(zoneId);
  const wanted = shopIds.filter(
    (id) => !(Number.isInteger(zone_) && zone_ > 0) || zoneOf.get(id) === zone_
  );
  const perShop = await Promise.all(
    wanted.map((id) => shopRevenueService.loadOrders(id, null, 1, 50, search))
  );
  const fees = await splitByBooking(hits.map((h) => h.id));
  const rows = [];
  wanted.forEach((id, i) => {
    const info = infoOf.get(id) || {};
    for (const o of perShop[i].rows) {
      rows.push({
        ...orderRow(o, fees.get(Number(o.id))),
        shopAddressId: id,
        businessInfoId: info.id || null,
        shopName: info.shopName || null,
      });
    }
  });
  // The order whose number starts with what was typed ("2253" → 2253-848786) first.
  const text = String(search).trim().replace(/^#/, "").toLowerCase();
  const rank = (r) => {
    const track = String(r.orderTrackId || "").toLowerCase();
    if (String(r.id) === text || track === text) return 0;
    if (track.startsWith(`${text}-`)) return 1;
    if (track.startsWith(text)) return 2;
    return 3;
  };
  return rows.sort((a, b) => rank(a) - rank(b) || Number(b.id) - Number(a.id)).slice(0, 50);
}

/**
 * One shop: what admin earned on each order in the range (with ramp badges).
 * With `search` (order number) the list looks across all dates; totals stay for the range.
 */
async function forShop(shopId, rawQuery = {}) {
  const { filters, range } = periodFilters(rawQuery);
  const search = searchText(rawQuery);
  const shop = await shopRevenueService.resolveShop(shopId);
  const [totals, listedStripeFees, allStripeFees, orders] = await Promise.all([
    shopRevenueService.loadPeriodTotals(shop.addressId, range),
    collectedStripeFees(shop.addressId, range),
    stripeFeesInRange({ range, shopAddressId: shop.addressId }),
    shopRevenueService.loadOrders(
      shop.addressId,
      search ? null : range,
      filters.page,
      filters.limit,
      search
    ),
  ]);
  const fees = await splitByBooking(orders.rows.map((o) => o.id));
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
      ...feeTotals({ adminTotal: totals.platformTake, listed: listedStripeFees, all: allStripeFees }),
    },
    search,
    orders: orders.rows.map((o) => orderRow(o, fees.get(Number(o.id)))),
    pagination: orders.pagination,
  };
}

module.exports = { listByShop, forShop, searchOrders, rampLabel };
