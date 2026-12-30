'use strict';

/**
 * What Stripe kept on every card payment, one row per Stripe balance transaction.
 * Filled by services/payments/stripeFeeService.js. Stripe does not give its fee back on a
 * refund, so a refunded order still has a cost here.
 */
const { tableExists } = require('../utils/migrationHelpers');

const TABLE = 'stripe_fees';

module.exports = {
  async up(queryInterface, Sequelize) {
    if (await tableExists(queryInterface, TABLE)) return;
    await queryInterface.createTable(TABLE, {
      id: { type: Sequelize.INTEGER, allowNull: false, autoIncrement: true, primaryKey: true },
      balanceTransactionId: { type: Sequelize.STRING(80), allowNull: false },
      bookingId: {
        type: Sequelize.INTEGER,
        allowNull: false,
        references: { model: 'bookings', key: 'id' },
        onUpdate: 'CASCADE',
        onDelete: 'CASCADE',
      },
      type: { type: Sequelize.STRING(40), allowNull: false },
      chargeType: { type: Sequelize.STRING(40), allowNull: true },
      paymentIntentId: { type: Sequelize.STRING(80), allowNull: true },
      amount: { type: Sequelize.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
      fee: { type: Sequelize.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
      net: { type: Sequelize.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
      currency: { type: Sequelize.STRING(3), allowNull: false },
      shopPays: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false },
      stripeCreatedAt: { type: Sequelize.DATE, allowNull: false },
      createdAt: { type: Sequelize.DATE, allowNull: false },
      updatedAt: { type: Sequelize.DATE, allowNull: false },
    });
    await queryInterface.addIndex(TABLE, ['balanceTransactionId'], { name: 'stripe_fees_txn', unique: true });
    await queryInterface.addIndex(TABLE, ['bookingId'], { name: 'stripe_fees_booking' });
    await queryInterface.addIndex(TABLE, ['stripeCreatedAt'], { name: 'stripe_fees_created' });
  },
  async down(queryInterface) {
    if (await tableExists(queryInterface, TABLE)) await queryInterface.dropTable(TABLE);
  },
};
