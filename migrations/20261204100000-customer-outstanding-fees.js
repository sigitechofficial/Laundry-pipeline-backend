'use strict';

/**
 * Customer outstanding fees: a cancellation, no-show or reschedule fee that could not be taken
 * when it happened (cash order, no saved card, declined card) becomes a debt the customer owes
 * to the shop of that order. It is added to the customer's next bill; whichever shop or card
 * collects it, the original shop is credited in full (shop A gets 100%).
 *
 * customer_outstanding_fees       one row per unpaid fee (status open → collected | waived)
 * customer_outstanding_fee_events audit trail of everything that happened to a fee
 */
const { tableExists } = require('../utils/migrationHelpers');

module.exports = {
  async up(queryInterface, Sequelize) {
    if (!(await tableExists(queryInterface, 'customer_outstanding_fees'))) {
      await queryInterface.createTable('customer_outstanding_fees', {
        id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true, allowNull: false },
        customerId: { type: Sequelize.INTEGER, allowNull: false },
        zoneId: { type: Sequelize.INTEGER, allowNull: true },
        feeType: { type: Sequelize.STRING(20), allowNull: false },
        sourceRefId: { type: Sequelize.INTEGER, allowNull: false },
        amount: { type: Sequelize.DECIMAL(10, 2), allowNull: false },
        currency: { type: Sequelize.STRING(3), allowNull: false },
        reason: { type: Sequelize.STRING(500), allowNull: true },
        status: { type: Sequelize.STRING(16), allowNull: false, defaultValue: 'open' },
        sourceBookingId: { type: Sequelize.INTEGER, allowNull: false },
        sourceOrderTrackId: { type: Sequelize.STRING(64), allowNull: true },
        sourceShopId: { type: Sequelize.INTEGER, allowNull: true },
        sourceShopUserId: { type: Sequelize.INTEGER, allowNull: true },
        appliedBookingId: { type: Sequelize.INTEGER, allowNull: true },
        appliedAt: { type: Sequelize.DATE, allowNull: true },
        collectedBookingId: { type: Sequelize.INTEGER, allowNull: true },
        collectedOrderTrackId: { type: Sequelize.STRING(64), allowNull: true },
        collectedShopId: { type: Sequelize.INTEGER, allowNull: true },
        collectedShopUserId: { type: Sequelize.INTEGER, allowNull: true },
        collectedVia: { type: Sequelize.STRING(10), allowNull: true },
        collectedAt: { type: Sequelize.DATE, allowNull: true },
        shopCreditWalletId: { type: Sequelize.INTEGER, allowNull: true },
        cashCollectedWalletId: { type: Sequelize.INTEGER, allowNull: true },
        waivedAt: { type: Sequelize.DATE, allowNull: true },
        waivedBy: { type: Sequelize.INTEGER, allowNull: true },
        waiveReason: { type: Sequelize.STRING(500), allowNull: true },
        createdAt: { type: Sequelize.DATE, allowNull: false },
        updatedAt: { type: Sequelize.DATE, allowNull: false },
      });
      await queryInterface.addIndex('customer_outstanding_fees', ['feeType', 'sourceRefId'], {
        unique: true,
        name: 'outstanding_fees_source_unique',
      });
      await queryInterface.addIndex('customer_outstanding_fees', ['customerId', 'status'], { name: 'outstanding_fees_customer_status' });
      await queryInterface.addIndex('customer_outstanding_fees', ['appliedBookingId'], { name: 'outstanding_fees_applied_booking' });
      await queryInterface.addIndex('customer_outstanding_fees', ['collectedBookingId'], { name: 'outstanding_fees_collected_booking' });
      await queryInterface.addIndex('customer_outstanding_fees', ['sourceBookingId'], { name: 'outstanding_fees_source_booking' });
    }
    if (!(await tableExists(queryInterface, 'customer_outstanding_fee_events'))) {
      await queryInterface.createTable('customer_outstanding_fee_events', {
        id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true, allowNull: false },
        feeId: { type: Sequelize.INTEGER, allowNull: false },
        action: { type: Sequelize.STRING(24), allowNull: false },
        bookingId: { type: Sequelize.INTEGER, allowNull: true },
        amount: { type: Sequelize.DECIMAL(10, 2), allowNull: true },
        actorType: { type: Sequelize.STRING(16), allowNull: true },
        actorId: { type: Sequelize.INTEGER, allowNull: true },
        note: { type: Sequelize.STRING(500), allowNull: true },
        createdAt: { type: Sequelize.DATE, allowNull: false },
        updatedAt: { type: Sequelize.DATE, allowNull: false },
      });
      await queryInterface.addIndex('customer_outstanding_fee_events', ['feeId'], { name: 'outstanding_fee_events_fee' });
    }
  },

  async down(queryInterface) {
    await queryInterface.dropTable('customer_outstanding_fee_events');
    await queryInterface.dropTable('customer_outstanding_fees');
  },
};
