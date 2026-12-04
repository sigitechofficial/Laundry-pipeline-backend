'use strict';
const { Model } = require('sequelize');

/** One storage message sent for a booking's storage period (kind: fee_soon | fee_started | unclaimed). */
module.exports = (sequelize, DataTypes) => {
  class storageFeeNotice extends Model {}
  storageFeeNotice.init(
    {
      id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
      bookingId: { type: DataTypes.INTEGER, allowNull: false },
      kind: { type: DataTypes.STRING(20), allowNull: false },
      periodStartedAt: { type: DataTypes.DATE, allowNull: false },
    },
    { sequelize, modelName: 'storageFeeNotice', tableName: 'storage_fee_notices' }
  );
  return storageFeeNotice;
};
