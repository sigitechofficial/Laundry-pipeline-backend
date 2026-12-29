'use strict';

/**
 * The shop and the admin control a running shift, and an idle driver is asked "Still working?".
 * driver_shifts: when they were asked, and when they said yes.
 * driver_shift_changes: what was done (start, pause, resume, end, fix, add, delete) and for whom (shop, admin).
 */
const { addColumnIfMissing, tableExists } = require('../utils/migrationHelpers');

const COLUMNS = (S) => [
  ['driver_shifts', 'idleAskedAt', { type: S.DATE, allowNull: true }],
  ['driver_shifts', 'stillWorkingAt', { type: S.DATE, allowNull: true }],
  ['driver_shift_changes', 'action', { type: S.STRING(10), allowNull: true }],
  ['driver_shift_changes', 'changedByRole', { type: S.STRING(10), allowNull: true }],
];

module.exports = {
  async up(queryInterface, Sequelize) {
    for (const [table, column, type] of COLUMNS(Sequelize)) await addColumnIfMissing(queryInterface, table, column, type);
  },
  async down(queryInterface, Sequelize) {
    for (const [table, column] of COLUMNS(Sequelize)) {
      if (await tableExists(queryInterface, table)) await queryInterface.removeColumn(table, column).catch(() => {});
    }
  },
};
