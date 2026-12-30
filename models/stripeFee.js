'use strict';

/** Stripe's fee on one card payment or refund — see migrations/20261230200000-stripe-fees.js. */
module.exports = (sequelize, DataTypes) => {
  const stripeFee = sequelize.define(
    'stripeFee',
    {
      balanceTransactionId: { type: DataTypes.STRING(80), allowNull: false, unique: true },
      bookingId: { type: DataTypes.INTEGER, allowNull: false },
      type: { type: DataTypes.STRING(40), allowNull: false },
      chargeType: { type: DataTypes.STRING(40), allowNull: true },
      paymentIntentId: { type: DataTypes.STRING(80), allowNull: true },
      amount: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
      fee: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
      net: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
      currency: { type: DataTypes.STRING(3), allowNull: false },
      // The shop of the order pays this fee (services/payments/stripeFeeShopShare.js).
      shopPays: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      stripeCreatedAt: { type: DataTypes.DATE, allowNull: false },
    },
    { tableName: 'stripe_fees' }
  );
  return stripeFee;
};
