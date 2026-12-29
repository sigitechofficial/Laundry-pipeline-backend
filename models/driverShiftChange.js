'use strict';
const { Model } = require('sequelize');

/** What the shop or an admin did to a shift, and what it was before. */
module.exports = (sequelize, DataTypes) => {
  class driverShiftChange extends Model {}
  const may = (type) => ({ type, allowNull: true });
  const { INTEGER, DATE, TEXT, STRING } = DataTypes;
  driverShiftChange.init(
    {
      shiftId: { type: INTEGER, allowNull: false },
      changedByUserId: may(INTEGER),
      changedByRole: may(STRING(10)), action: may(STRING(10)),
      beforeStartedAt: may(DATE), beforeEndedAt: may(DATE), beforeBreaks: may(TEXT),
      afterStartedAt: may(DATE), afterEndedAt: may(DATE), afterBreaks: may(TEXT),
      reason: { type: STRING(300), allowNull: false },
    },
    { sequelize, modelName: 'driverShiftChange', tableName: 'driver_shift_changes' }
  );
  return driverShiftChange;
};
