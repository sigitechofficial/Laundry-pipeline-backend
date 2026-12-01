'use strict';
const { Model } = require('sequelize');

/** One reminder sent to a customer about items on hold (services/onHoldReminderService.js). */
module.exports = (sequelize, DataTypes) => {
  class onHoldReminder extends Model {}
  onHoldReminder.init(
    {
      bookingId: { type: DataTypes.INTEGER, allowNull: false },
      // 'system' (automatic) | 'shop' | 'admin'
      sentBy: { type: DataTypes.STRING(16), allowNull: false },
      actorUserId: { type: DataTypes.INTEGER, allowNull: true },
      itemCount: { type: DataTypes.INTEGER, allowNull: true },
    },
    { sequelize, modelName: 'onHoldReminder', tableName: 'onHoldReminders' }
  );
  return onHoldReminder;
};
