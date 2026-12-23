'use strict';

/**
 * The one zone an admin-panel staff member works in, for custom roles with
 * scope "zone" (several managers may share a zone). The Zone Admin system role
 * keeps using zones.zoneAdminId. NULL = no zone of their own. Safe to run twice.
 */
const { addColumnIfMissing, removeColumnIfExists } = require('../utils/migrationHelpers');

module.exports = {
  async up(queryInterface, Sequelize) {
    await addColumnIfMissing(queryInterface, 'users', 'adminZoneId', {
      type: Sequelize.INTEGER,
      allowNull: true,
      defaultValue: null,
    });
  },

  async down(queryInterface) {
    await removeColumnIfExists(queryInterface, 'users', 'adminZoneId');
  },
};
