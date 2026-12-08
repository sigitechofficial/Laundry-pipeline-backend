'use strict';

/** Stripe webhook events received — see migrations/20261208150000-stripe-webhook-events.js. */
module.exports = (sequelize, DataTypes) => {
  const stripeWebhookEvent = sequelize.define(
    'stripeWebhookEvent',
    {
      id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
      eventId: { type: DataTypes.STRING(100), allowNull: false, unique: true },
      type: { type: DataTypes.STRING(80), allowNull: false },
      livemode: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      objectId: { type: DataTypes.STRING(100), allowNull: true },
      paymentIntentId: { type: DataTypes.STRING(100), allowNull: true },
      bookingId: { type: DataTypes.INTEGER, allowNull: true },
      status: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'received' },
      note: { type: DataTypes.STRING(500), allowNull: true },
      payload: { type: DataTypes.TEXT('medium'), allowNull: true },
    },
    { tableName: 'stripe_webhook_events' }
  );
  return stripeWebhookEvent;
};
