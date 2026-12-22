'use strict';

/**
 * Who created a shop staff account: the admin panel or the shop app, and
 * which user did it (an admin, the shop owner or a manager). Older accounts
 * stay NULL ("not recorded"). Safe to run twice.
 */
const { tableExists } = require('../utils/migrationHelpers');

const TABLE = 'users';

module.exports = {
  async up(queryInterface, Sequelize) {
    if (!(await tableExists(queryInterface, TABLE))) return;
    const cols = await queryInterface.describeTable(TABLE);
    if (!cols.createdVia) {
      await queryInterface.addColumn(TABLE, 'createdVia', {
        type: Sequelize.STRING(16),
        allowNull: true,
        defaultValue: null,
      });
    }
    if (!cols.createdByUserId) {
      await queryInterface.addColumn(TABLE, 'createdByUserId', {
        type: Sequelize.INTEGER,
        allowNull: true,
        defaultValue: null,
      });
    }
  },

  async down(queryInterface) {
    if (!(await tableExists(queryInterface, TABLE))) return;
    const cols = await queryInterface.describeTable(TABLE);
    if (cols.createdByUserId) await queryInterface.removeColumn(TABLE, 'createdByUserId');
    if (cols.createdVia) await queryInterface.removeColumn(TABLE, 'createdVia');
  },
};
