'use strict';

/**
 * Admin alerts, kept: one row per admin, so the panel's bell can list and count them.
 * Before this an alert was only a browser push, gone when the browser did not show it.
 */
const { tableExists } = require('../utils/migrationHelpers');

const TABLE = 'admin_alerts';

module.exports = {
  async up(queryInterface, Sequelize) {
    if (await tableExists(queryInterface, TABLE)) return;
    await queryInterface.createTable(TABLE, {
      id: { type: Sequelize.INTEGER, allowNull: false, autoIncrement: true, primaryKey: true },
      adminUserId: {
        type: Sequelize.INTEGER,
        allowNull: false,
        references: { model: 'users', key: 'id' },
        onUpdate: 'CASCADE',
        onDelete: 'CASCADE',
      },
      alertType: { type: Sequelize.STRING(64), allowNull: false },
      priority: { type: Sequelize.STRING(10), allowNull: false, defaultValue: 'normal' },
      title: { type: Sequelize.STRING(150), allowNull: false },
      body: { type: Sequelize.STRING(500), allowNull: true },
      bookingId: { type: Sequelize.INTEGER, allowNull: true },
      ticketId: { type: Sequelize.INTEGER, allowNull: true },
      readAt: { type: Sequelize.DATE, allowNull: true },
      createdAt: { type: Sequelize.DATE, allowNull: false },
      updatedAt: { type: Sequelize.DATE, allowNull: false },
    });
    await queryInterface.addIndex(TABLE, ['adminUserId', 'readAt'], { name: 'admin_alerts_admin_read' });
    await queryInterface.addIndex(TABLE, ['createdAt'], { name: 'admin_alerts_created' });
  },
  async down(queryInterface) {
    if (await tableExists(queryInterface, TABLE)) await queryInterface.dropTable(TABLE);
  },
};
