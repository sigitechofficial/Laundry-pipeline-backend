'use strict';

/**
 * Admin panel speed: the bookings table had no index on the columns every admin list,
 * count, dashboard and shop-row subquery filters by (status, zone, shop, customer,
 * driver, date). Each of those read the whole table. Indexes only; no data changes.
 */
const INDEXES = [
  ['idx_bookings_zone_status_created', ['zoneId', 'bookingStatusId', 'createdAt']],
  ['idx_bookings_status_created', ['bookingStatusId', 'createdAt']],
  ['idx_bookings_created', ['createdAt']],
  ['idx_bookings_shop_status', ['laundryShopId', 'bookingStatusId']],
  ['idx_bookings_customer', ['customerId']],
  ['idx_bookings_driver', ['driverId']],
  ['idx_bookings_delivery_driver', ['deliveryDriverId']],
];

async function indexExists(queryInterface, table, name) {
  try {
    const rows = await queryInterface.showIndex(table);
    return (rows || []).some((r) => r?.name === name);
  } catch (_) {
    return false;
  }
}

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface) {
    let columns;
    try {
      columns = await queryInterface.describeTable('bookings');
    } catch (_) {
      return;
    }
    for (const [name, cols] of INDEXES) {
      if (!cols.every((c) => columns[c])) continue;
      if (await indexExists(queryInterface, 'bookings', name)) continue;
      await queryInterface.addIndex('bookings', cols, { name });
    }
  },

  async down(queryInterface) {
    for (const [name] of INDEXES) {
      if (await indexExists(queryInterface, 'bookings', name)) {
        await queryInterface.removeIndex('bookings', name);
      }
    }
  },
};
