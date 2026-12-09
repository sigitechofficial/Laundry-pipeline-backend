'use strict';

/**
 * What a "don't clean" answer took off the bill, saved when the removal is applied
 * (services/Agent/onHoldRemovalService.js → utils/onHoldRemovalRecord.js), so the admin
 * payment breakdown shows each returned item, its pieces, price and add-ons even after
 * the invoice line is gone.
 *
 * OnHoldConfirmations.removedPieces   pieces taken off the invoice
 * OnHoldConfirmations.removedAmount   money taken off the bill (item + its add-ons)
 * OnHoldConfirmations.removedDetail   JSON text: { itemName, unitPrice, pieces, pieceNo,
 *                                     pieceCount, itemAmount, addOns[{name,price,units,amount}],
 *                                     amount, source }
 *
 * TEXT, not JSON: the live database is MariaDB (JSON comes back as text there anyway).
 */
const COLUMNS = (Sequelize) => [
  ['OnHoldConfirmations', 'removedPieces', { type: Sequelize.INTEGER, allowNull: true }],
  ['OnHoldConfirmations', 'removedAmount', { type: Sequelize.DECIMAL(10, 2), allowNull: true }],
  ['OnHoldConfirmations', 'removedDetail', { type: Sequelize.TEXT, allowNull: true }],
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
