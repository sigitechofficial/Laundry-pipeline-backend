'use strict';
const { Model } = require('sequelize');

/** Audit trail: one row for everything that happens to an outstanding fee. */
module.exports = (sequelize, DataTypes) => {
  class customerOutstandingFeeEvent extends Model {
    static associate(models) {
      customerOutstandingFeeEvent.belongsTo(models.customerOutstandingFee, { foreignKey: 'feeId', as: 'fee' });
    }
  }

  customerOutstandingFeeEvent.init(
    {
      feeId: { type: DataTypes.INTEGER, allowNull: false },
      // created | added_to_bill | removed_from_bill | collected | shop_credited | waived
      action: { type: DataTypes.STRING(24), allowNull: false },
      bookingId: { type: DataTypes.INTEGER, allowNull: true },
      amount: { type: DataTypes.DECIMAL(10, 2), allowNull: true },
      actorType: { type: DataTypes.STRING(16), allowNull: true },
      actorId: { type: DataTypes.INTEGER, allowNull: true },
      note: { type: DataTypes.STRING(500), allowNull: true },
    },
    { sequelize, modelName: 'customerOutstandingFeeEvent', tableName: 'customer_outstanding_fee_events' }
  );

  return customerOutstandingFeeEvent;
};
