'use strict';

/**
 * The shop's note for one service line (e.g. "Trousers x3: press with a crease"),
 * with or without add-ons. Printed on the receipt and on that line's garment tags.
 * Older lines stay NULL. Safe to run twice.
 */
const { tableExists } = require('../utils/migrationHelpers');

const TABLE = 'customerSelectedServiceLines';

module.exports = {
  async up(queryInterface, Sequelize) {
    if (!(await tableExists(queryInterface, TABLE))) return;
    const cols = await queryInterface.describeTable(TABLE);
    if (!cols.instructions) {
      await queryInterface.addColumn(TABLE, 'instructions', {
        type: Sequelize.TEXT,
        allowNull: true,
        defaultValue: null,
      });
    }
  },

  async down(queryInterface) {
    if (!(await tableExists(queryInterface, TABLE))) return;
    const cols = await queryInterface.describeTable(TABLE);
    if (cols.instructions) await queryInterface.removeColumn(TABLE, 'instructions');
  },
};
