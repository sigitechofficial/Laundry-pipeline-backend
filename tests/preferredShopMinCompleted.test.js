'use strict';

/**
 * Preferred shop needs a minimum number of completed orders for the customer
 * (runtime setting preferredShopMinCompletedOrders). No database needed.
 */

const assert = require('assert');
const Module = require('module');

let completedRows = [];
let assignedShopId = null;
let loadedShopIds = null;

const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (request === '../models' || request.endsWith('/models')) {
    return {
      booking: { findAll: async () => completedRows },
      addressDb: {
        findAll: async ({ where }) => {
          loadedShopIds = [...where.id[Object.getOwnPropertySymbols(where.id)[0]]];
          return [];
        },
      },
      users: {},
      agentSelectServices: {},
      bussinessInformation: {},
      sequelize: { fn() {}, col() {}, literal() {} },
    };
  }
  if (request === './Admin/customerShopAssignmentService') {
    return { getActiveAssignmentShopAddressId: async () => assignedShopId };
  }
  if (request === './Admin/runtimeSettingsService') {
    return { getInteger: async () => 2 };
  }
  if (request === './Admin/shopAssignmentPolicyService') {
    return { getRestrictedShopUserIds: async () => ({ preferredExcluded: new Set() }) };
  }
  if (request === '../utils/shopWorkingHours') return { isShopEligibleForBroadcast: async () => true };
  if (request === '../utils/countryTimeZone') return { getCountryContextFromZoneId: async () => ({}) };
  if (request === '../utils/shopSlotCapacity') return { evaluateShopSlotCapacity: async () => ({ allowed: true }) };
  return originalLoad.call(this, request, parent, isMain);
};

const {
  rankShopsByCompletedOrders,
  resolvePreferredShop,
  SKIP_REASONS,
  DEFAULT_MIN_COMPLETED_ORDERS,
} = require('../services/preferredShopResolver');

const rows = (...ids) => ids.map((laundryShopId) => ({ laundryShopId }));

(async () => {
  assert.strictEqual(DEFAULT_MIN_COMPLETED_ORDERS, 2);

  // Newest first: shop 5 once, shop 7 twice, shop 9 three times.
  const history = rows(5, 7, 9, 7, 9, 9);
  assert.deepStrictEqual(rankShopsByCompletedOrders(history, 1).shopIds, [5, 7, 9]);
  assert.deepStrictEqual(rankShopsByCompletedOrders(history, 2).shopIds, [7, 9]);
  assert.deepStrictEqual(rankShopsByCompletedOrders(history, 3).shopIds, [9]);
  assert.deepStrictEqual(rankShopsByCompletedOrders(history, 4).shopIds, []);
  assert.strictEqual(rankShopsByCompletedOrders(history, 4).anyHistory, true);
  assert.strictEqual(rankShopsByCompletedOrders([], 2).anyHistory, false);
  // Bad values fall back to 1; rows without a shop are ignored.
  assert.deepStrictEqual(rankShopsByCompletedOrders(rows(5, null, 0), 0).shopIds, [5]);

  const args = { customerId: 1, zoneId: 3, services: [{ serviceId: 24 }] };

  // One completed order with the shop: not a returning customer yet (setting 2).
  completedRows = rows(5);
  let result = await resolvePreferredShop(args);
  assert.strictEqual(result.shop, null);
  assert.strictEqual(result.skipReason, SKIP_REASONS.BELOW_MIN_COMPLETED);

  // No completed orders at all.
  completedRows = [];
  result = await resolvePreferredShop(args);
  assert.strictEqual(result.skipReason, SKIP_REASONS.NO_HISTORY);

  // Two completed orders with shop 5: it becomes the candidate.
  completedRows = rows(5, 6, 5);
  loadedShopIds = null;
  result = await resolvePreferredShop(args);
  assert.deepStrictEqual(result.candidateShopIds, [5]);
  assert.deepStrictEqual(loadedShopIds, [5]);

  // An explicit override (setting = 1) lets the last shop in.
  result = await resolvePreferredShop({ ...args, minCompletedOrders: 1 });
  assert.deepStrictEqual(result.candidateShopIds, [5, 6]);

  // Admin-assigned shop needs no completed orders.
  completedRows = [];
  assignedShopId = 12;
  result = await resolvePreferredShop(args);
  assert.deepStrictEqual(result.candidateShopIds, [12]);
  assignedShopId = null;

  assert.ok(SKIP_REASONS.BELOW_MIN_COMPLETED.length <= 64);
  console.log('preferredShopMinCompleted.test.js passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
