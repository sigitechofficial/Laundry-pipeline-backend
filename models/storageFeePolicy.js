'use strict';
const { Model } = require('sequelize');

/** Storage fee rules for one zone (zoneId NULL = every zone without its own row). */
module.exports = (sequelize, DataTypes) => {
  class storageFeePolicy extends Model {}
  storageFeePolicy.init(
    {
      id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
      zoneId: { type: DataTypes.INTEGER, allowNull: true },
      isActive: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
      freeDays: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 7 },
      dailyFee: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 1 },
      maxFee: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 20 },
      reminderDaysBefore: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 2 },
      unclaimedAlertDays: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 30 },
      updatedBy: { type: DataTypes.INTEGER, allowNull: true },
    },
    { sequelize, modelName: 'storageFeePolicy', tableName: 'storage_fee_policies' }
  );
  return storageFeePolicy;
};
