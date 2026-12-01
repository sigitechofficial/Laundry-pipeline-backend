'use strict';
const { Model } = require('sequelize');

/** A private calendar subscription link of a shop user (services/calendar/calendarFeedService.js). */
module.exports = (sequelize, DataTypes) => {
  class calendarFeedToken extends Model {}
  calendarFeedToken.init(
    {
      userId: { type: DataTypes.INTEGER, allowNull: false },
      token: { type: DataTypes.STRING(64), allowNull: false, unique: true },
      revokedAt: { type: DataTypes.DATE, allowNull: true },
      lastUsedAt: { type: DataTypes.DATE, allowNull: true },
    },
    { sequelize, modelName: 'calendarFeedToken', tableName: 'calendarFeedTokens' }
  );
  return calendarFeedToken;
};
