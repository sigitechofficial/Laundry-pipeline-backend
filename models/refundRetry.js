'use strict';

/** Failed automatic card refunds and their retries — see migrations/20261208170000-paid-after-booking-and-refund-retries.js. */
module.exports = (sequelize, DataTypes) => {
  const refundRetry = sequelize.define(
    'refundRetry',
    {
      id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
      bookingId: { type: DataTypes.INTEGER, allowNull: false },
      kind: { type: DataTypes.STRING(40), allowNull: false, defaultValue: 'card_overpayment' },
      status: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'pending' },
      attempts: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      maxAttempts: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 6 },
      nextAttemptAt: { type: DataTypes.DATE, allowNull: true },
      lockedUntil: { type: DataTypes.DATE, allowNull: true },
      payload: { type: DataTypes.TEXT, allowNull: true },
      lastError: { type: DataTypes.STRING(500), allowNull: true },
      lastResult: { type: DataTypes.TEXT, allowNull: true },
      refundedAmount: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
      alertedAt: { type: DataTypes.DATE, allowNull: true },
      retriedBy: { type: DataTypes.INTEGER, allowNull: true },
    },
    { tableName: 'refund_retries' }
  );
  return refundRetry;
};
