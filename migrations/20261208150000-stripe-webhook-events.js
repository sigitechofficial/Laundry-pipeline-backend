'use strict';

/**
 * stripe_webhook_events: every Stripe webhook event received (signature checked),
 * once per event id. Used to skip repeats and to see what Stripe told us about an
 * order (refund failed, payment failed, hold expired, dispute).
 *
 * `payload` is TEXT holding JSON (live runs MariaDB, JSON columns come back as text).
 */
const { tableExists } = require('../utils/migrationHelpers');

const TABLE = 'stripe_webhook_events';

module.exports = {
  async up(queryInterface, Sequelize) {
    if (await tableExists(queryInterface, TABLE)) return;
    await queryInterface.createTable(TABLE, {
      id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true, allowNull: false },
      eventId: { type: Sequelize.STRING(100), allowNull: false, unique: true },
      type: { type: Sequelize.STRING(80), allowNull: false },
      livemode: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false },
      objectId: { type: Sequelize.STRING(100), allowNull: true }, // pi_ / re_ / ch_ / dp_
      paymentIntentId: { type: Sequelize.STRING(100), allowNull: true },
      bookingId: { type: Sequelize.INTEGER, allowNull: true },
      status: { type: Sequelize.STRING(16), allowNull: false, defaultValue: 'received' }, // processed | ignored | alerted | failed
      note: { type: Sequelize.STRING(500), allowNull: true },
      payload: { type: Sequelize.TEXT('medium'), allowNull: true },
      createdAt: { type: Sequelize.DATE, allowNull: false },
      updatedAt: { type: Sequelize.DATE, allowNull: false },
    });
    await queryInterface.addIndex(TABLE, ['bookingId', 'id'], { name: 'stripe_webhook_events_booking' });
    await queryInterface.addIndex(TABLE, ['paymentIntentId'], { name: 'stripe_webhook_events_pi' });
  },

  async down(queryInterface) {
    if (await tableExists(queryInterface, TABLE)) await queryInterface.dropTable(TABLE);
  },
};
