'use strict';
const { Model } = require('sequelize');

/** One leg of one order done by one driver (see migrations/20261228120000-driver-trips.js). */
module.exports = (sequelize, DataTypes) => {
  class driverTrip extends Model {}
  // A new object each: Sequelize writes the column's name into it.
  const date = () => ({ type: DataTypes.DATE, allowNull: true });
  const int = () => ({ type: DataTypes.INTEGER, allowNull: true });
  driverTrip.init(
    {
      driverId: { type: DataTypes.INTEGER, allowNull: false },
      shopOwnerId: int(),
      shopAddressId: int(),
      zoneId: int(),
      bookingId: { type: DataTypes.INTEGER, allowNull: false },
      leg: { type: DataTypes.STRING(10), allowNull: false },
      startedAt: date(),
      arrivedAt: date(),
      customerDoneAt: date(),
      endedAt: date(),
      expectedSeconds: int(),
      outcome: { type: DataTypes.STRING(20), allowNull: true },
      openKey: { type: DataTypes.STRING(40), allowNull: true },
      source: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'live' },
      reviewedAt: date(),
      reviewedByUserId: int(),
      reviewReason: { type: DataTypes.STRING(300), allowNull: true },
    },
    { sequelize, modelName: 'driverTrip', tableName: 'driver_trips' }
  );
  return driverTrip;
};
