'use strict';
const { Model } = require('sequelize');
const { jsonColumn } = require('../utils/jsonColumn');

/**
 * Settlement of a booking cancelled after its last missed pickup (refund of the payment minus
 * the no-show fee, or hold released): audit trail + "already settled" marker, one per booking.
 * See migrations/20261207100000-missed-pickup-settlements.js.
 */
module.exports = (sequelize, DataTypes) => {
  class missedPickupSettlement extends Model {
    static associate(models) {
      missedPickupSettlement.belongsTo(models.booking, { foreignKey: 'bookingId', as: 'booking' });
      missedPickupSettlement.belongsTo(models.users, { foreignKey: 'actorUserId', as: 'actor', constraints: false });
    }
  }

  missedPickupSettlement.init(
    {
      bookingId: { type: DataTypes.INTEGER, allowNull: false, unique: true },
      attemptId: { type: DataTypes.INTEGER, allowNull: true },
      // auto | admin
      source: { type: DataTypes.STRING(10), allowNull: false },
      // processing | succeeded | failed
      status: { type: DataTypes.STRING(12), allowNull: false },
      actorType: { type: DataTypes.STRING(10), allowNull: true },
      actorUserId: { type: DataTypes.INTEGER, allowNull: true },
      currency: { type: DataTypes.STRING(10), allowNull: true },
      paidAmount: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
      feeAmount: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
      feeRetained: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
      refundAmount: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
      holdReleased: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      feeTakenSeparately: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      // MariaDB (live) returns JSON columns as text: jsonColumn parses it.
      result: jsonColumn(DataTypes, 'result', { allowNull: true }),
      error: { type: DataTypes.STRING(1000), allowNull: true },
    },
    { sequelize, modelName: 'missedPickupSettlement', tableName: 'missed_pickup_settlements' }
  );

  return missedPickupSettlement;
};
