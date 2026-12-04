'use strict';

/**
 * On-hold: which invoice line (and repair garment) a hold is about, so the customer's
 * "don't clean" removes the right pieces when an item is on the invoice more than once.
 *
 * targetServiceRowId  customerSelectedServices.id (kept across invoice saves)
 * targetLineNum       split line number inside that row (split line ids change on every save)
 * targetSignature     JSON: the line as it was when chosen (quantity + add-ons), to find it
 *                     again after the invoice is edited
 * targetRepairItemId  customerSelectedRepairItems.id when one repair garment is meant
 * targetChosenBy      auto | shop | customer | admin
 * removeAddOnIds      JSON array of addOnServiceIds the customer / admin asked to take off too
 */
const COLUMNS = (Sequelize) => ({
  targetServiceRowId: { type: Sequelize.INTEGER, allowNull: true },
  targetLineNum: { type: Sequelize.INTEGER, allowNull: true },
  targetSignature: { type: Sequelize.TEXT, allowNull: true },
  targetRepairItemId: { type: Sequelize.INTEGER, allowNull: true },
  targetChosenBy: { type: Sequelize.STRING(16), allowNull: true },
  removeAddOnIds: { type: Sequelize.TEXT, allowNull: true },
});

module.exports = {
  async up(queryInterface, Sequelize) {
    const table = await queryInterface.describeTable('OnHoldConfirmations');
    for (const [name, def] of Object.entries(COLUMNS(Sequelize))) {
      if (!table[name]) await queryInterface.addColumn('OnHoldConfirmations', name, def);
    }
  },
  async down(queryInterface, Sequelize) {
    const table = await queryInterface.describeTable('OnHoldConfirmations');
    for (const name of Object.keys(COLUMNS(Sequelize))) {
      if (table[name]) await queryInterface.removeColumn('OnHoldConfirmations', name);
    }
  },
};
