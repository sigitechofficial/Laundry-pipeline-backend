'use strict';

/**
 * Add-ons per piece (utils/addOnPieces.js).
 *
 * customerSelectedServiceAddOns.pieces  JSON text: 1-based piece numbers inside the add-on's
 *                                       line, e.g. [1] or [1,2]; null = not known (older
 *                                       app builds, 1-piece lines)
 * OnHoldConfirmations.targetPieceNo     which piece of the target line the hold is about
 *                                       (1-based); null = not known
 *
 * TEXT, not JSON: the live database is MariaDB (JSON comes back as text there anyway).
 */
const COLUMNS = (Sequelize) => [
  ['customerSelectedServiceAddOns', 'pieces', { type: Sequelize.TEXT, allowNull: true }],
  ['OnHoldConfirmations', 'targetPieceNo', { type: Sequelize.INTEGER, allowNull: true }],
];

module.exports = {
  async up(queryInterface, Sequelize) {
    for (const [tableName, name, def] of COLUMNS(Sequelize)) {
      const table = await queryInterface.describeTable(tableName);
      if (!table[name]) await queryInterface.addColumn(tableName, name, def);
    }
  },
  async down(queryInterface, Sequelize) {
    for (const [tableName, name] of COLUMNS(Sequelize)) {
      const table = await queryInterface.describeTable(tableName);
      if (table[name]) await queryInterface.removeColumn(tableName, name);
    }
  },
};
