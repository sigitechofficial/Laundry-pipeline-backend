'use strict';
const { Model } = require('sequelize');

/**
 * One invited friend (services/referrals/referralService.js).
 *   status:        unverified (sign-up not confirmed yet) | active | review | rejected
 *   rewardStatus:  waiting | review | given | capped | reversed | none
 */
module.exports = (sequelize, DataTypes) => {
  class customerReferral extends Model {
    static associate(models) {
      customerReferral.belongsTo(models.users, { foreignKey: 'referrerId', as: 'referrer' });
      customerReferral.belongsTo(models.users, { foreignKey: 'refereeId', as: 'referee' });
      customerReferral.belongsTo(models.referralProgram, { foreignKey: 'programId', as: 'program' });
    }
  }

  customerReferral.init(
    {
      referrerId: { type: DataTypes.INTEGER, allowNull: false },
      refereeId: { type: DataTypes.INTEGER, allowNull: false, unique: true },
      programId: { type: DataTypes.INTEGER, allowNull: false },
      promotionId: { type: DataTypes.INTEGER, allowNull: true },
      code: { type: DataTypes.STRING(16), allowNull: false },
      source: { type: DataTypes.STRING(16), allowNull: false },
      status: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'active' },
      riskFlags: { type: DataTypes.TEXT, allowNull: true },
      expiresAt: { type: DataTypes.DATE, allowNull: true },
      firstBookingId: { type: DataTypes.INTEGER, allowNull: true },
      rewardAmount: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
      rewardStatus: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'waiting' },
      rewardNote: { type: DataTypes.STRING(255), allowNull: true },
      rewardEntryId: { type: DataTypes.INTEGER, allowNull: true },
      rewardedAt: { type: DataTypes.DATE, allowNull: true },
      rewardReversedAt: { type: DataTypes.DATE, allowNull: true },
      reviewedBy: { type: DataTypes.INTEGER, allowNull: true },
      reviewedAt: { type: DataTypes.DATE, allowNull: true },
      reviewNote: { type: DataTypes.STRING(500), allowNull: true },
      signupDeviceId: { type: DataTypes.STRING(36), allowNull: true },
    },
    {
      sequelize,
      modelName: 'customerReferral',
      tableName: 'customer_referrals',
    }
  );

  return customerReferral;
};
