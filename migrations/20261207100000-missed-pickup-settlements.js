'use strict';

/**
 * missed_pickup_settlements: one row per booking cancelled after its last missed pickup, once
 * its money has been settled (refund of what was paid minus the no-show fee, or the card hold
 * released). It is the audit trail (who, when, how much, the full result) and the marker that
 * keeps a booking from being settled twice:
 *   - source 'auto'  the driver's last failed pickup settled it (actorUserId = driver / shop);
 *   - source 'admin' an admin settled an order cancelled before the refund existed
 *                    (GET/POST /admin/missedPickupRefunds).
 * status: processing (lock while it runs) → succeeded | failed (an admin may retry a failed one).
 */
const { tableExists } = require('../utils/migrationHelpers');

module.exports = {
  async up(queryInterface, Sequelize) {
    if (await tableExists(queryInterface, 'missed_pickup_settlements')) return;
    await queryInterface.createTable('missed_pickup_settlements', {
      id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true, allowNull: false },
      bookingId: { type: Sequelize.INTEGER, allowNull: false },
      attemptId: { type: Sequelize.INTEGER, allowNull: true },
      source: { type: Sequelize.STRING(10), allowNull: false },
      status: { type: Sequelize.STRING(12), allowNull: false },
      actorType: { type: Sequelize.STRING(10), allowNull: true },
      actorUserId: { type: Sequelize.INTEGER, allowNull: true },
      currency: { type: Sequelize.STRING(10), allowNull: true },
      paidAmount: { type: Sequelize.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
      feeAmount: { type: Sequelize.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
      feeRetained: { type: Sequelize.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
      refundAmount: { type: Sequelize.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
      holdReleased: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false },
      feeTakenSeparately: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false },
      result: { type: Sequelize.JSON, allowNull: true },
      error: { type: Sequelize.STRING(1000), allowNull: true },
      createdAt: { type: Sequelize.DATE, allowNull: false },
      updatedAt: { type: Sequelize.DATE, allowNull: false },
    });
    await queryInterface.addIndex('missed_pickup_settlements', ['bookingId'], {
      unique: true,
      name: 'missed_pickup_settlements_booking_unique',
    });
  },

  async down(queryInterface) {
    await queryInterface.dropTable('missed_pickup_settlements');
  },
};
