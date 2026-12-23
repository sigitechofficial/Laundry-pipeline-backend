'use strict';
const { Model } = require('sequelize');

/** One saved version of the Referral settings (services/referrals/referralService.js). */
module.exports = (sequelize, DataTypes) => {
  class referralProgram extends Model {
    static associate() {}
  }

  referralProgram.init(
    {
      isCurrent: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      enabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      friendDiscountMode: { type: DataTypes.STRING(8), allowNull: false, defaultValue: 'amount' },
      friendDiscountValue: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
      friendMaxDiscount: { type: DataTypes.DECIMAL(10, 2), allowNull: true },
      friendMinOrder: { type: DataTypes.DECIMAL(10, 2), allowNull: true },
      friendValidDays: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 30 },
      rewardAmount: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
      rewardMaxPerReferrer: { type: DataTypes.INTEGER, allowNull: true },
      rewardExpiryDays: { type: DataTypes.INTEGER, allowNull: true },
      currency: { type: DataTypes.STRING(3), allowNull: false },
      promotionId: { type: DataTypes.INTEGER, allowNull: true },
      createdBy: { type: DataTypes.INTEGER, allowNull: true },
      changeNote: { type: DataTypes.STRING(500), allowNull: true },
      // Checks that send a referral to an admin first, comma list; NULL = all (older rows).
      reviewChecks: { type: DataTypes.STRING(100), allowNull: true },
    },
    {
      sequelize,
      modelName: 'referralProgram',
      tableName: 'referral_programs',
    }
  );

  return referralProgram;
};
