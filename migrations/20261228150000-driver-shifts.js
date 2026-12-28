'use strict';

/**
 * driver_shifts: when a driver was working, with breaks (JSON text). `openKey` (the driver's id)
 * is set while it runs, so a driver has one open shift at most. `trackState` is where
 * utils/driverShift.js `follow` is. driver_shift_changes keeps what an admin corrected.
 * driver_track_parts: stops and drives during a shift; the road itself is not kept.
 */
const { tableExists, addColumnIfMissing } = require('../utils/migrationHelpers');

const SHIFTS = 'driver_shifts';
const CHANGES = 'driver_shift_changes';
const PARTS = 'driver_track_parts';

module.exports = {
  async up(queryInterface, Sequelize) {
    const id = { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true, allowNull: false };
    const must = (type) => ({ type, allowNull: false });
    const may = (type) => ({ type, allowNull: true });
    const { INTEGER, DATE, TEXT, STRING, DOUBLE } = Sequelize;
    const stamps = { createdAt: must(DATE), updatedAt: must(DATE) };
    await addColumnIfMissing(queryInterface, 'driver_trips', 'expectedSeconds', may(INTEGER));
    if (!(await tableExists(queryInterface, CHANGES))) {
      await queryInterface.createTable(CHANGES, {
        id, shiftId: must(INTEGER), changedByUserId: may(INTEGER),
        beforeStartedAt: may(DATE), beforeEndedAt: may(DATE), beforeBreaks: may(TEXT),
        afterStartedAt: may(DATE), afterEndedAt: may(DATE), afterBreaks: may(TEXT),
        reason: must(STRING(300)), ...stamps,
      });
      await queryInterface.addIndex(CHANGES, ['shiftId'], { name: 'driver_shift_changes_shift' });
    }
    if (!(await tableExists(queryInterface, PARTS))) {
      await queryInterface.createTable(PARTS, {
        id, driverId: must(INTEGER), shiftId: must(INTEGER), kind: must(STRING(10)), // stop | drive
        startedAt: must(DATE), endedAt: must(DATE), lat: may(DOUBLE), lng: may(DOUBLE),
        metres: { type: INTEGER, allowNull: false, defaultValue: 0 }, ...stamps,
      });
      await queryInterface.addIndex(PARTS, ['driverId', 'startedAt'], { name: 'driver_track_parts_driver' });
    }
    if (await tableExists(queryInterface, SHIFTS)) return;
    await queryInterface.createTable(SHIFTS, {
      id, driverId: must(INTEGER), shopOwnerId: may(INTEGER), shopAddressId: may(INTEGER), zoneId: may(INTEGER),
      startedAt: must(DATE), endedAt: may(DATE), breaks: may(TEXT),
      startedBy: { type: STRING(10), allowNull: false, defaultValue: 'driver' }, // driver | job | admin
      endedBy: may(STRING(10)), // driver | server | admin
      openKey: may(STRING(20)), trackState: may(TEXT), remindedAt: may(DATE),
      reviewedAt: may(DATE), reviewedByUserId: may(INTEGER), reviewReason: may(STRING(300)), ...stamps,
    });
    await queryInterface.addIndex(SHIFTS, ['openKey'], { name: 'driver_shifts_open', unique: true });
    await queryInterface.addIndex(SHIFTS, ['driverId', 'startedAt'], { name: 'driver_shifts_driver' });
    await queryInterface.addIndex(SHIFTS, ['shopOwnerId', 'startedAt'], { name: 'driver_shifts_shop' });
    await queryInterface.addIndex(SHIFTS, ['startedAt'], { name: 'driver_shifts_start' });
  },

  async down(queryInterface) {
    for (const t of [PARTS, CHANGES, SHIFTS]) {
      // eslint-disable-next-line no-await-in-loop
      if (await tableExists(queryInterface, t)) await queryInterface.dropTable(t);
    }
  },
};
