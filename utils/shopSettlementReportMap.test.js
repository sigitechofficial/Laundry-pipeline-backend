"use strict";

const assert = require("assert");
const {
  mapSettlementReport,
  emptySettlementReport,
} = require("./shopSettlementReportMap");

const mapped = mapSettlementReport({
  ordersPaid: 10,
  customers: 7,
  cashOrders: 6,
  cardOrders: 4,
  mixedOrders: 1,
  cashCustomers: 5,
  cardCustomers: 4,
  mixedCustomers: 1,
  gross: 100,
  laundry: 80,
  serviceFee: 10,
  platformCommission: 16,
  platformTake: 26,
  shopNet: 60,
  driverEarnings: 8,
  discount: 2,
  cashGross: 55,
  cardGross: 45,
  mixedGross: 12,
  cashLaundry: 40,
  cardLaundry: 40,
  mixedLaundry: 10,
  cashServiceFee: 6,
  cardServiceFee: 4,
  mixedServiceFee: 1,
  cashCommission: 8,
  cardCommission: 8,
  mixedCommission: 2,
  cashPlatformTake: 14,
  cardPlatformTake: 12,
  mixedPlatformTake: 3,
  cashShopNet: 30,
  cardShopNet: 30,
  mixedShopNet: 8,
});

assert.strictEqual(mapped.ordersPaid, 10);
assert.strictEqual(mapped.customers, 7);
assert.strictEqual(mapped.customersWhoUsedBoth, 2);
assert.strictEqual(mapped.platformTake, 26);
assert.strictEqual(mapped.serviceFee, 10);
assert.strictEqual(mapped.cash.orders, 6);
assert.strictEqual(mapped.card.orders, 4);
assert.strictEqual(mapped.mixed.orders, 1);
assert.strictEqual(mapped.card.customers, 4);
assert.deepStrictEqual(emptySettlementReport().card.orders, 0);

const reconciled = mapSettlementReport({
  ordersPaid: 2,
  customers: 2,
  gross: 334,
  laundry: 279,
  serviceFee: 80,
  discount: 15,
  refunded: 10,
  bookingTips: 0,
  paidAtBooking: 0,
  rescheduleCharges: 0,
});
assert.strictEqual(reconciled.orderTotal, 359);
assert.strictEqual(reconciled.refunded, 10);
assert.strictEqual(reconciled.customersPaidNet, 334);
assert.strictEqual(emptySettlementReport().customersPaidNet, 0);

// The stored bill (£44) is already after the £10 discount: it must not come off twice.
const discounted = mapSettlementReport({
  gross: 44, laundry: 15, serviceFee: 20, discount: 10, orderTotal: 44,
  shopNet: 19.2, platformCommission: 4.8, platformTake: 24.8,
});
assert.strictEqual(discounted.orderTotal, 54);
assert.strictEqual(discounted.laundry, 34);
assert.strictEqual(discounted.customersPaidNet, 44);
assert.strictEqual(discounted.shopNet + discounted.platformTake, discounted.customersPaidNet);

console.log("shopSettlementReportMap tests passed");
