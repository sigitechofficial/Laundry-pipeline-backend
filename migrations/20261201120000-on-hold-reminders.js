'use strict';

const { tableExists, addColumnIfMissing, removeColumnIfExists } = require('../utils/migrationHelpers');

/**
 * On-hold reminders: the customer is reminded to answer items a shop put on hold.
 * - bussinessInformations.onHoldAutoReminder: automatic reminders on for this shop
 *   (admin switch; when off, the shop and admins remind by hand).
 * - onHoldReminders: every reminder sent (who, when), for the next due time, the
 *   spacing between reminders and the order's history.
 */
/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    await addColumnIfMissing(queryInterface, 'bussinessInformations', 'onHoldAutoReminder', {
      type: Sequelize.BOOLEAN,
      allowNull: false,
      defaultValue: true,
    });

    if (!(await tableExists(queryInterface, 'onHoldReminders'))) {
      await queryInterface.createTable('onHoldReminders', {
        id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true, allowNull: false },
        bookingId: { type: Sequelize.INTEGER, allowNull: false },
        // 'system' (automatic) | 'shop' | 'admin'
        sentBy: { type: Sequelize.STRING(16), allowNull: false },
        actorUserId: { type: Sequelize.INTEGER, allowNull: true },
        itemCount: { type: Sequelize.INTEGER, allowNull: true },
        createdAt: { type: Sequelize.DATE, allowNull: false },
        updatedAt: { type: Sequelize.DATE, allowNull: false },
      });
      await queryInterface.addIndex('onHoldReminders', ['bookingId', 'createdAt'], {
        name: 'onHoldReminders_booking_created',
      });
    }
  },

  async down(queryInterface) {
    if (await tableExists(queryInterface, 'onHoldReminders')) {
      await queryInterface.dropTable('onHoldReminders');
    }
    await removeColumnIfExists(queryInterface, 'bussinessInformations', 'onHoldAutoReminder');
  },
};
