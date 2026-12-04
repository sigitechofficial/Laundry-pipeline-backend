'use strict';
const { Model } = require('sequelize');

/** A fee the customer did not pay when it happened (see services/outstandingFeeService.js). */
module.exports = (sequelize, DataTypes) => {
  class customerOutstandingFee extends Model {
    static associate(models) {
      customerOutstandingFee.belongsTo(models.users, { foreignKey: 'customerId', as: 'customer' });
      customerOutstandingFee.belongsTo(models.booking, { foreignKey: 'sourceBookingId', as: 'sourceBooking' });
      customerOutstandingFee.belongsTo(models.booking, { foreignKey: 'collectedBookingId', as: 'collectedBooking' });
      customerOutstandingFee.belongsTo(models.addressDb, { foreignKey: 'sourceShopId', as: 'sourceShop' });
      customerOutstandingFee.belongsTo(models.addressDb, { foreignKey: 'collectedShopId', as: 'collectedShop' });
      customerOutstandingFee.hasMany(models.customerOutstandingFeeEvent, { foreignKey: 'feeId', as: 'events' });
    }
  }

  customerOutstandingFee.init(
    {
      customerId: { type: DataTypes.INTEGER, allowNull: false },
      zoneId: { type: DataTypes.INTEGER, allowNull: true },
      // cancellation | no_show | reschedule
      feeType: { type: DataTypes.STRING(20), allowNull: false },
      // cancelBookings.id | bookingAttempts.id | booking_reschedules.id
      sourceRefId: { type: DataTypes.INTEGER, allowNull: false },
      amount: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
      currency: { type: DataTypes.STRING(3), allowNull: false },
      reason: { type: DataTypes.STRING(500), allowNull: true },
      // open | collected | waived
      status: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'open' },
      sourceBookingId: { type: DataTypes.INTEGER, allowNull: false },
      sourceOrderTrackId: { type: DataTypes.STRING(64), allowNull: true },
      sourceShopId: { type: DataTypes.INTEGER, allowNull: true },
      sourceShopUserId: { type: DataTypes.INTEGER, allowNull: true },
      appliedBookingId: { type: DataTypes.INTEGER, allowNull: true },
      appliedAt: { type: DataTypes.DATE, allowNull: true },
      collectedBookingId: { type: DataTypes.INTEGER, allowNull: true },
      collectedOrderTrackId: { type: DataTypes.STRING(64), allowNull: true },
      collectedShopId: { type: DataTypes.INTEGER, allowNull: true },
      collectedShopUserId: { type: DataTypes.INTEGER, allowNull: true },
      collectedVia: { type: DataTypes.STRING(10), allowNull: true },
      collectedAt: { type: DataTypes.DATE, allowNull: true },
      shopCreditWalletId: { type: DataTypes.INTEGER, allowNull: true },
      cashCollectedWalletId: { type: DataTypes.INTEGER, allowNull: true },
      shopShareAmount: { type: DataTypes.DECIMAL(10, 2), allowNull: true },
      platformShareAmount: { type: DataTypes.DECIMAL(10, 2), allowNull: true },
      stripePaymentIntentId: { type: DataTypes.STRING(255), allowNull: true },
      waivedAt: { type: DataTypes.DATE, allowNull: true },
      waivedBy: { type: DataTypes.INTEGER, allowNull: true },
      waiveReason: { type: DataTypes.STRING(500), allowNull: true },
    },
    { sequelize, modelName: 'customerOutstandingFee', tableName: 'customer_outstanding_fees' }
  );

  return customerOutstandingFee;
};
