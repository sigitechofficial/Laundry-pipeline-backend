'use strict';
const { Model } = require('sequelize');

/** What a customer's calendar was last sent for an order (services/calendar/calendarChangeService.js). */
module.exports = (sequelize, DataTypes) => {
  class bookingCalendarState extends Model {}
  bookingCalendarState.init(
    {
      bookingId: { type: DataTypes.INTEGER, allowNull: false, unique: true },
      fingerprint: { type: DataTypes.STRING(128), allowNull: false },
      // 'confirmation' | 'update' | 'cancel' | 'seen'
      lastKind: { type: DataTypes.STRING(16), allowNull: false },
      lastSentAt: { type: DataTypes.DATE, allowNull: true },
      // SEQUENCE of the last .ics sent: the next one is always higher
      lastSequence: { type: DataTypes.INTEGER, allowNull: true },
    },
    { sequelize, modelName: 'bookingCalendarState', tableName: 'bookingCalendarStates' }
  );
  return bookingCalendarState;
};
