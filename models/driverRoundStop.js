'use strict';
const { Model } = require('sequelize');

/** A stop of a driver's round (see migrations/20261216150000-driver-round-stops.js). */
module.exports = (sequelize, DataTypes) => {
  class driverRoundStop extends Model {}
  // A new object each: Sequelize writes the column's name into it.
  const date = () => ({ type: DataTypes.DATE, allowNull: true });
  driverRoundStop.init(
    {
      driverId: { type: DataTypes.INTEGER, allowNull: false },
      bookingId: { type: DataTypes.INTEGER, allowNull: false },
      leg: { type: DataTypes.STRING(10), allowNull: false },
      position: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      placed: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      driveSeconds: { type: DataTypes.INTEGER, allowNull: true },
      driveFromBookingId: { type: DataTypes.INTEGER, allowNull: true },
      windowFrom: date(),
      windowTo: date(),
      startedAt: date(),
      arrivedAt: date(),
      waitToldAt: date(),
      nextToldAt: date(),
      followToldAt: date(), // push: "nearly with you" (can watch the van, a stop still before)
      closedAt: date(),
      closeReason: { type: DataTypes.STRING(30), allowNull: true },
    },
    { sequelize, modelName: 'driverRoundStop', tableName: 'driver_round_stops' }
  );
  return driverRoundStop;
};
