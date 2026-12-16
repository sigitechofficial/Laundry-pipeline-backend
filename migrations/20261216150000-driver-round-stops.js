'use strict';

/**
 * driver_round_stops: the order in which a driver does their collections and deliveries, and
 * what each customer was last told about it (utils/driverRound.js). One row per driver, order
 * and leg; `closedAt` is set when the stop is done, taken out or given to another driver. The
 * booking's own status stays the truth about the trip itself.
 */
const { tableExists } = require('../utils/migrationHelpers');

const TABLE = 'driver_round_stops';

module.exports = {
  async up(queryInterface, Sequelize) {
    if (await tableExists(queryInterface, TABLE)) return;
    const date = { type: Sequelize.DATE, allowNull: true };
    await queryInterface.createTable(TABLE, {
      id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true, allowNull: false },
      driverId: { type: Sequelize.INTEGER, allowNull: false },
      bookingId: { type: Sequelize.INTEGER, allowNull: false },
      leg: { type: Sequelize.STRING(10), allowNull: false }, // pickup | delivery
      position: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 0 },
      placed: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false }, // order set by the driver
      driveSeconds: { type: Sequelize.INTEGER, allowNull: true }, // road time from driveFromBookingId
      driveFromBookingId: { type: Sequelize.INTEGER, allowNull: true },
      windowFrom: date, // time window the customer was told
      windowTo: date,
      startedAt: date, // "I'm on the way" tapped
      arrivedAt: date,
      waitToldAt: date, // push: "3 stops before you"
      nextToldAt: date, // push: "You're next" (or "Driver on the way")
      closedAt: date,
      closeReason: { type: Sequelize.STRING(30), allowNull: true },
      createdAt: { type: Sequelize.DATE, allowNull: false },
      updatedAt: { type: Sequelize.DATE, allowNull: false },
    });
    await queryInterface.addIndex(TABLE, ['driverId', 'bookingId', 'leg'], {
      name: 'driver_round_stops_driver_booking_leg',
      unique: true,
    });
    await queryInterface.addIndex(TABLE, ['closedAt', 'driverId'], { name: 'driver_round_stops_open' });
    await queryInterface.addIndex(TABLE, ['bookingId', 'closedAt'], { name: 'driver_round_stops_booking' });
  },

  async down(queryInterface) {
    if (await tableExists(queryInterface, TABLE)) await queryInterface.dropTable(TABLE);
  },
};
