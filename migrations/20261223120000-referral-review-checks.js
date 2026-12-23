'use strict';

/**
 * Referral settings: which checks send a referral to an admin first (same phone number,
 * email, phone/app install, first order to the inviter's address). Comma list; NULL keeps
 * every check on, as before. Safe to run twice.
 */
const { tableExists } = require('../utils/migrationHelpers');

const TABLE = 'referral_programs';

module.exports = {
  async up(queryInterface, Sequelize) {
    if (!(await tableExists(queryInterface, TABLE))) return;
    const cols = await queryInterface.describeTable(TABLE);
    if (!cols.reviewChecks) {
      await queryInterface.addColumn(TABLE, 'reviewChecks', {
        type: Sequelize.STRING(100),
        allowNull: true,
        defaultValue: null,
      });
    }
  },

  async down(queryInterface) {
    if (!(await tableExists(queryInterface, TABLE))) return;
    const cols = await queryInterface.describeTable(TABLE);
    if (cols.reviewChecks) await queryInterface.removeColumn(TABLE, 'reviewChecks');
  },
};
