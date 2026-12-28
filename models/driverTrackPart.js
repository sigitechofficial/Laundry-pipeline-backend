'use strict';
const { Model } = require('sequelize');

/** A stop or a drive during a shift (utils/driverShift.js). */
module.exports = (sequelize, DataTypes) => {
  class driverTrackPart extends Model {}
  const must = (type) => ({ type, allowNull: false });
  const { INTEGER, DATE, STRING, DOUBLE } = DataTypes;
  driverTrackPart.init(
    {
      driverId: must(INTEGER), shiftId: must(INTEGER), kind: must(STRING(10)), startedAt: must(DATE), endedAt: must(DATE),
      lat: { type: DOUBLE, allowNull: true }, lng: { type: DOUBLE, allowNull: true },
      metres: { type: INTEGER, allowNull: false, defaultValue: 0 },
    },
    { sequelize, modelName: 'driverTrackPart', tableName: 'driver_track_parts' }
  );
  return driverTrackPart;
};
