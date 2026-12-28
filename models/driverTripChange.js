'use strict';
const { Model } = require('sequelize');

/** A correction of a driver's trip times by an admin. Rows are only ever added. */
module.exports = (sequelize, DataTypes) => {
  class driverTripChange extends Model {}
  const date = () => ({ type: DataTypes.DATE, allowNull: true });
  driverTripChange.init(
    {
      tripId: { type: DataTypes.INTEGER, allowNull: false },
      changedByUserId: { type: DataTypes.INTEGER, allowNull: true },
      beforeStartedAt: date(),
      beforeEndedAt: date(),
      afterStartedAt: date(),
      afterEndedAt: date(),
      reason: { type: DataTypes.STRING(300), allowNull: false },
    },
    { sequelize, modelName: 'driverTripChange', tableName: 'driver_trip_changes' }
  );
  return driverTripChange;
};
