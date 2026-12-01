'use strict';

const { addColumnIfMissing, removeColumnIfExists } = require('../utils/migrationHelpers');

/**
 * Tip for a recurring series, set by the customer or an admin.
 * NULL: not set, so each new order copies the booking-time tip of the order it
 * is generated from (the behaviour before this column). 0 = no tip.
 */
/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    await addColumnIfMissing(queryInterface, 'recurringPlans', 'tipAmount', {
      type: Sequelize.DECIMAL(10, 2),
      allowNull: true,
    });
    await addColumnIfMissing(queryInterface, 'recurringPlans', 'tipUpdatedAt', {
      type: Sequelize.DATE,
      allowNull: true,
    });
    await addColumnIfMissing(queryInterface, 'recurringPlans', 'tipUpdatedBy', {
      type: Sequelize.STRING(20),
      allowNull: true,
    });
  },

  async down(queryInterface) {
    await removeColumnIfExists(queryInterface, 'recurringPlans', 'tipUpdatedBy');
    await removeColumnIfExists(queryInterface, 'recurringPlans', 'tipUpdatedAt');
    await removeColumnIfExists(queryInterface, 'recurringPlans', 'tipAmount');
  },
};
