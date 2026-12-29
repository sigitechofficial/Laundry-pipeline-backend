'use strict';
const { Model } = require('sequelize');

/** When a driver was working (see migrations/20261228150000-driver-shifts.js). */
module.exports = (sequelize, DataTypes) => {
  class driverShift extends Model {}
  const may = (type) => ({ type, allowNull: true });
  const { INTEGER, DATE, TEXT, STRING } = DataTypes;
  driverShift.init(
    {
      driverId: { type: INTEGER, allowNull: false },
      shopOwnerId: may(INTEGER), shopAddressId: may(INTEGER), zoneId: may(INTEGER),
      startedAt: { type: DATE, allowNull: false },
      endedAt: may(DATE),
      breaks: may(TEXT),
      startedBy: { type: STRING(10), allowNull: false, defaultValue: 'driver' },
      endedBy: may(STRING(10)),
      openKey: may(STRING(20)),
      trackState: may(TEXT),
      remindedAt: may(DATE),
      idleAskedAt: may(DATE), stillWorkingAt: may(DATE),
      reviewedAt: may(DATE), reviewedByUserId: may(INTEGER), reviewReason: may(STRING(300)),
    },
    { sequelize, modelName: 'driverShift', tableName: 'driver_shifts' }
  );
  return driverShift;
};
