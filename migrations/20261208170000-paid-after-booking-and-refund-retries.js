'use strict';

/**
 * 1. billingDetails.paidAfterBooking: card money the order already holds above the pickup
 *    payment, kept only while a bill that was paid is repriced upwards and the difference is
 *    still due (services/payments/repriceSettlementService.js). The amount due is then
 *    total − paid at booking − discount − paidAfterBooking, so only the difference is charged.
 * 2. refund_retries: automatic card refunds that failed, retried with backoff
 *    (services/payments/refundRetryService.js); after the last try an admin alert, and the
 *    admin can retry from the order.
 *
 * `payload` is TEXT holding JSON (live runs MariaDB, JSON columns come back as text).
 */
const { tableExists, addColumnIfMissing, removeColumnIfExists } = require('../utils/migrationHelpers');

const TABLE = 'refund_retries';

module.exports = {
  async up(queryInterface, Sequelize) {
    await addColumnIfMissing(queryInterface, 'billingDetails', 'paidAfterBooking', {
      type: Sequelize.DECIMAL(10, 2),
      allowNull: false,
      defaultValue: 0,
    });
    if (await tableExists(queryInterface, TABLE)) return;
    await queryInterface.createTable(TABLE, {
      id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true, allowNull: false },
      bookingId: { type: Sequelize.INTEGER, allowNull: false },
      kind: { type: Sequelize.STRING(40), allowNull: false, defaultValue: 'card_overpayment' },
      status: { type: Sequelize.STRING(16), allowNull: false, defaultValue: 'pending' }, // pending | running | succeeded | failed | cancelled
      attempts: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 0 },
      maxAttempts: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 6 },
      nextAttemptAt: { type: Sequelize.DATE, allowNull: true },
      lockedUntil: { type: Sequelize.DATE, allowNull: true },
      payload: { type: Sequelize.TEXT, allowNull: true },
      lastError: { type: Sequelize.STRING(500), allowNull: true },
      lastResult: { type: Sequelize.TEXT, allowNull: true },
      refundedAmount: { type: Sequelize.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
      alertedAt: { type: Sequelize.DATE, allowNull: true },
      retriedBy: { type: Sequelize.INTEGER, allowNull: true },
      createdAt: { type: Sequelize.DATE, allowNull: false },
      updatedAt: { type: Sequelize.DATE, allowNull: false },
    });
    await queryInterface.addIndex(TABLE, ['status', 'nextAttemptAt'], { name: 'refund_retries_due' });
    await queryInterface.addIndex(TABLE, ['bookingId', 'id'], { name: 'refund_retries_booking' });
  },

  async down(queryInterface) {
    if (await tableExists(queryInterface, TABLE)) await queryInterface.dropTable(TABLE);
    await removeColumnIfExists(queryInterface, 'billingDetails', 'paidAfterBooking');
  },
};
