'use strict';

/**
 * Customer policy fees, part 2:
 * - customer_outstanding_fees: how each fee was split (shop / platform) and the Stripe charge
 *   when it was taken by card at the time.
 * - storage_fee_policies: storage fee rules per zone (zoneId NULL = every zone without its own).
 * - storage_fee_notices: one row per storage message sent (no repeats).
 * - recurringPlans: payment method chosen for the next orders of a series, and why it is paused.
 */
module.exports = {
  async up(queryInterface, Sequelize) {
    const fees = await queryInterface.describeTable('customer_outstanding_fees');
    if (!fees.shopShareAmount) {
      await queryInterface.addColumn('customer_outstanding_fees', 'shopShareAmount', { type: Sequelize.DECIMAL(10, 2), allowNull: true });
    }
    if (!fees.platformShareAmount) {
      await queryInterface.addColumn('customer_outstanding_fees', 'platformShareAmount', { type: Sequelize.DECIMAL(10, 2), allowNull: true });
    }
    if (!fees.stripePaymentIntentId) {
      await queryInterface.addColumn('customer_outstanding_fees', 'stripePaymentIntentId', { type: Sequelize.STRING(255), allowNull: true });
    }

    const tables = (await queryInterface.showAllTables()).map((t) => (typeof t === 'string' ? t : t.tableName));
    if (!tables.includes('storage_fee_policies')) {
      await queryInterface.createTable('storage_fee_policies', {
        id: { type: Sequelize.INTEGER, primaryKey: true, autoIncrement: true },
        zoneId: { type: Sequelize.INTEGER, allowNull: true },
        isActive: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: true },
        freeDays: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 7 },
        dailyFee: { type: Sequelize.DECIMAL(10, 2), allowNull: false, defaultValue: 1 },
        maxFee: { type: Sequelize.DECIMAL(10, 2), allowNull: false, defaultValue: 20 },
        reminderDaysBefore: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 2 },
        unclaimedAlertDays: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 30 },
        updatedBy: { type: Sequelize.INTEGER, allowNull: true },
        createdAt: { type: Sequelize.DATE, allowNull: false },
        updatedAt: { type: Sequelize.DATE, allowNull: false },
      });
      await queryInterface.addIndex('storage_fee_policies', ['zoneId'], { unique: true, name: 'storage_fee_policies_zone_unique' });
    }
    if (!tables.includes('storage_fee_notices')) {
      await queryInterface.createTable('storage_fee_notices', {
        id: { type: Sequelize.INTEGER, primaryKey: true, autoIncrement: true },
        bookingId: { type: Sequelize.INTEGER, allowNull: false },
        kind: { type: Sequelize.STRING(20), allowNull: false },
        periodStartedAt: { type: Sequelize.DATE, allowNull: false },
        createdAt: { type: Sequelize.DATE, allowNull: false },
        updatedAt: { type: Sequelize.DATE, allowNull: false },
      });
      await queryInterface.addIndex('storage_fee_notices', ['bookingId', 'kind', 'periodStartedAt'], { unique: true, name: 'storage_fee_notices_unique' });
    }

    const plans = await queryInterface.describeTable('recurringPlans');
    if (!plans.paymentType) {
      await queryInterface.addColumn('recurringPlans', 'paymentType', { type: Sequelize.STRING(10), allowNull: true });
    }
    if (!plans.pauseReason) {
      await queryInterface.addColumn('recurringPlans', 'pauseReason', { type: Sequelize.STRING(40), allowNull: true });
    }
  },

  async down(queryInterface) {
    await queryInterface.removeColumn('recurringPlans', 'pauseReason').catch(() => {});
    await queryInterface.removeColumn('recurringPlans', 'paymentType').catch(() => {});
    await queryInterface.dropTable('storage_fee_notices').catch(() => {});
    await queryInterface.dropTable('storage_fee_policies').catch(() => {});
    await queryInterface.removeColumn('customer_outstanding_fees', 'stripePaymentIntentId').catch(() => {});
    await queryInterface.removeColumn('customer_outstanding_fees', 'platformShareAmount').catch(() => {});
    await queryInterface.removeColumn('customer_outstanding_fees', 'shopShareAmount').catch(() => {});
  },
};
