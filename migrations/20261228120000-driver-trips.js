'use strict';

/**
 * driver_trips: every collection and delivery a driver set off on, with its times
 * (utils/driverHours.js). `openKey` ("<booking>:<leg>") is set while the trip runs, so an order's
 * leg has one open trip at most. driver_trip_changes keeps what an admin corrected.
 *
 * The first run also fills in the trips of the last 90 days from the orders' status history.
 */
const { tableExists } = require('../utils/migrationHelpers');
const { tripsFromHistory } = require('../utils/driverHours');

const TRIPS = 'driver_trips';
const CHANGES = 'driver_trip_changes';

async function fillFromHistory(queryInterface) {
  const q = (sql, replacements) => queryInterface.sequelize.query(sql, { replacements, type: 'SELECT' });
  const history = await q(
    `SELECT h.id, h.bookingId, h.bookingStatusId, h.createdAt, h.actorType, h.actorUserId
       FROM bookingHistories h
      WHERE h.createdAt >= DATE_SUB(NOW(), INTERVAL 90 DAY) AND h.bookingId IS NOT NULL
      ORDER BY h.bookingId, h.createdAt, h.id`
  );
  const byBooking = new Map();
  for (const h of history) {
    if (!byBooking.has(h.bookingId)) byBooking.set(h.bookingId, []);
    byBooking.get(h.bookingId).push({ id: h.id, statusId: h.bookingStatusId, at: h.createdAt, actorType: h.actorType, actorUserId: h.actorUserId });
  }
  const ids = [...byBooking.keys()];
  const out = [];
  for (let i = 0; i < ids.length; i += 500) {
    // eslint-disable-next-line no-await-in-loop
    const bookings = await q(
      `SELECT b.id, b.driverId, b.deliveryDriverId, b.pickupCompletedByUserId, b.deliveryCompletedByUserId,
              b.zoneId, b.laundryShopId, a.userId AS shopOwnerId
         FROM bookings b LEFT JOIN addressDbs a ON a.id = b.laundryShopId
        WHERE b.id IN (:ids)`,
      { ids: ids.slice(i, i + 500) }
    );
    for (const b of bookings) {
      const driverOf = (leg, row) => {
        if (row.actorUserId && ['driver', 'agent'].includes(row.actorType)) return row.actorUserId;
        return leg === 'delivery'
          ? b.deliveryCompletedByUserId || b.deliveryDriverId || b.shopOwnerId
          : b.pickupCompletedByUserId || b.driverId;
      };
      for (const t of tripsFromHistory(byBooking.get(b.id), { driverOf })) {
        const date = (v) => (v == null ? null : new Date(v));
        out.push({
          driverId: t.driverId, shopOwnerId: b.shopOwnerId || null, shopAddressId: b.laundryShopId || null,
          zoneId: b.zoneId || null, bookingId: b.id, leg: t.leg, outcome: t.outcome, source: 'history',
          startedAt: date(t.startedAt), arrivedAt: date(t.arrivedAt), customerDoneAt: date(t.customerDoneAt), endedAt: date(t.endedAt),
          createdAt: new Date(), updatedAt: new Date(),
        });
      }
    }
  }
  // eslint-disable-next-line no-await-in-loop
  for (let i = 0; i < out.length; i += 200) await queryInterface.bulkInsert(TRIPS, out.slice(i, i + 200));
  console.log(`[driver_trips] ${out.length} trips filled in from the last 90 days`);
}

module.exports = {
  async up(queryInterface, Sequelize) {
    const id = { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true, allowNull: false };
    const int = { type: Sequelize.INTEGER, allowNull: true };
    const date = { type: Sequelize.DATE, allowNull: true };
    const stamp = { type: Sequelize.DATE, allowNull: false };
    if (!(await tableExists(queryInterface, CHANGES))) {
      await queryInterface.createTable(CHANGES, {
        id,
        tripId: { type: Sequelize.INTEGER, allowNull: false },
        changedByUserId: int,
        beforeStartedAt: date,
        beforeEndedAt: date,
        afterStartedAt: date,
        afterEndedAt: date,
        reason: { type: Sequelize.STRING(300), allowNull: false },
        createdAt: stamp,
        updatedAt: stamp,
      });
      await queryInterface.addIndex(CHANGES, ['tripId'], { name: 'driver_trip_changes_trip' });
    }
    if (await tableExists(queryInterface, TRIPS)) return;
    await queryInterface.createTable(TRIPS, {
      id,
      driverId: { type: Sequelize.INTEGER, allowNull: false },
      shopOwnerId: int,
      shopAddressId: int,
      zoneId: int,
      bookingId: { type: Sequelize.INTEGER, allowNull: false },
      leg: { type: Sequelize.STRING(10), allowNull: false }, // pickup | delivery
      startedAt: date, // null: done without ever tapping "I'm on the way"
      arrivedAt: date,
      customerDoneAt: date, // laundry collected, or handed over
      endedAt: date, // collected laundry at the shop, or the delivery done
      outcome: { type: Sequelize.STRING(20), allowNull: true },
      openKey: { type: Sequelize.STRING(40), allowNull: true },
      source: { type: Sequelize.STRING(10), allowNull: false, defaultValue: 'live' }, // live | history
      reviewedAt: date,
      reviewedByUserId: int,
      reviewReason: { type: Sequelize.STRING(300), allowNull: true },
      createdAt: stamp,
      updatedAt: stamp,
    });
    await queryInterface.addIndex(TRIPS, ['openKey'], { name: 'driver_trips_open', unique: true });
    await queryInterface.addIndex(TRIPS, ['driverId', 'startedAt'], { name: 'driver_trips_driver_start' });
    await queryInterface.addIndex(TRIPS, ['shopOwnerId', 'startedAt'], { name: 'driver_trips_shop_start' });
    await queryInterface.addIndex(TRIPS, ['startedAt'], { name: 'driver_trips_start' });
    await queryInterface.addIndex(TRIPS, ['bookingId', 'leg'], { name: 'driver_trips_booking' });
    try {
      await fillFromHistory(queryInterface);
    } catch (err) {
      // Old trips are a bonus: a deploy must not stop for them.
      console.error('[driver_trips] history not filled in:', err.message);
    }
  },

  async down(queryInterface) {
    for (const t of [CHANGES, TRIPS]) {
      // eslint-disable-next-line no-await-in-loop
      if (await tableExists(queryInterface, t)) await queryInterface.dropTable(t);
    }
  },
};
