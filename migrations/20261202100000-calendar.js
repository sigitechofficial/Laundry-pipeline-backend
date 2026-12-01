'use strict';

const { tableExists } = require('../utils/migrationHelpers');

/**
 * Add to calendar.
 * - bookingCalendarStates: what the customer's calendar was last sent for an order
 *   (pickup / delivery times, or cancelled), so a change is announced once with an
 *   updated .ics (services/calendar/calendarChangeService.js).
 * - calendarFeedTokens: private links shop owners, managers and drivers subscribe to
 *   in Google / Apple / Outlook calendar (services/calendar/calendarFeedService.js).
 */
/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    if (!(await tableExists(queryInterface, 'bookingCalendarStates'))) {
      await queryInterface.createTable('bookingCalendarStates', {
        id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true, allowNull: false },
        bookingId: { type: Sequelize.INTEGER, allowNull: false, unique: true },
        // pickup date|from|to|delivery date|from|to, or 'cancelled'
        fingerprint: { type: Sequelize.STRING(128), allowNull: false },
        // 'confirmation' | 'update' | 'cancel' | 'seen'
        lastKind: { type: Sequelize.STRING(16), allowNull: false },
        lastSentAt: { type: Sequelize.DATE, allowNull: true },
        // SEQUENCE of the last .ics sent: the next one is always higher
        lastSequence: { type: Sequelize.INTEGER, allowNull: true },
        createdAt: { type: Sequelize.DATE, allowNull: false },
        updatedAt: { type: Sequelize.DATE, allowNull: false },
      });
    }

    if (!(await tableExists(queryInterface, 'calendarFeedTokens'))) {
      await queryInterface.createTable('calendarFeedTokens', {
        id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true, allowNull: false },
        userId: { type: Sequelize.INTEGER, allowNull: false },
        token: { type: Sequelize.STRING(64), allowNull: false, unique: true },
        revokedAt: { type: Sequelize.DATE, allowNull: true },
        lastUsedAt: { type: Sequelize.DATE, allowNull: true },
        createdAt: { type: Sequelize.DATE, allowNull: false },
        updatedAt: { type: Sequelize.DATE, allowNull: false },
      });
      await queryInterface.addIndex('calendarFeedTokens', ['userId', 'revokedAt'], {
        name: 'calendarFeedTokens_user_revoked',
      });
    }
  },

  async down(queryInterface) {
    if (await tableExists(queryInterface, 'calendarFeedTokens')) {
      await queryInterface.dropTable('calendarFeedTokens');
    }
    if (await tableExists(queryInterface, 'bookingCalendarStates')) {
      await queryInterface.dropTable('bookingCalendarStates');
    }
  },
};
