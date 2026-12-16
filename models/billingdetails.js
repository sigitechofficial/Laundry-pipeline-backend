'use strict';
const {
  Model
} = require('sequelize');
module.exports = (sequelize, DataTypes) => {
  class billingDetails extends Model {
    /**
     * Helper method for defining associations.
     * This method is not a part of Sequelize lifecycle.
     * The `models/index` file will call this method automatically.
     */
    static associate(models) {
      billingDetails.belongsTo(models.booking, {
        foreignKey: 'bookingId',
        as: 'booking'
      });
    }
  }
  billingDetails.init({
    bookingId: {
      type: DataTypes.INTEGER,
      allowNull: true,
      references: {
        model: 'bookings',
        key: 'id'
      }
    },
    upfrontAmount: {
      type: DataTypes.DECIMAL(10,2),
      allowNull: true,
    },
    discount: {
      type: DataTypes.DECIMAL(10,2),
      allowNull: true,
    },
    total: {
      type: DataTypes.DECIMAL(10,2),
      allowNull: true,
    },
    zoneAdminCommission: {
      type: DataTypes.DECIMAL(10,2),
      allowNull: true,
    },
    agentEarning: {
      type: DataTypes.DECIMAL(10,2),
      allowNull: true,
    },
    serviceCharge: {
      type: DataTypes.DECIMAL(10,2),
      allowNull: true,
    },
    categoryCharge: {
      type: DataTypes.DECIMAL(10,2),
      allowNull: true,
    },
    pickupDriverEarning: {
      type: DataTypes.DECIMAL(10,2),
      allowNull: true,
    },
    deliveryDriverEarning: {
      type: DataTypes.DECIMAL(10,2),
      allowNull: true,
    },
    paymentStatus: {
      type: DataTypes.ENUM('Paid','Pending','Failed'),
      defaultValue: 'Pending'
    },
    prepaidTipAmount: {
      type: DataTypes.DECIMAL(10, 2),
      allowNull: true,
    },
    // Part of the booking payment (minimum + service fee + tip) paid with customer credit;
    // the card paid the rest (docs/CREDIT_AT_BOOKING.md).
    creditAtBooking: {
      type: DataTypes.DECIMAL(10, 2),
      allowNull: false,
      defaultValue: 0,
    },
    // Card money held above the pickup payment while a repriced bill's difference is due
    // (services/payments/repriceSettlementService.js); 0 otherwise.
    paidAfterBooking: {
      type: DataTypes.DECIMAL(10, 2),
      allowNull: false,
      defaultValue: 0,
    },
    // £ of this bill's promotion discount the shop pays (off its earning); see utils/promotionFunding.js.
    promotionShopShare: {
      type: DataTypes.DECIMAL(10, 2),
      allowNull: true,
    },
  }, {
    sequelize,
    modelName: 'billingDetails',
  });
  return billingDetails;
};