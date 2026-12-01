'use strict';

const { addColumnIfMissing, removeColumnIfExists } = require('../utils/migrationHelpers');

/** Why the customer chose to have an on-hold item returned uncleaned (utils/onHoldReturnReasons.js). */
/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    await addColumnIfMissing(queryInterface, 'OnHoldConfirmations', 'returnReasonCode', {
      type: Sequelize.STRING(32),
      allowNull: true,
    });
  },
  async down(queryInterface) {
    await removeColumnIfExists(queryInterface, 'OnHoldConfirmations', 'returnReasonCode');
  },
};
