'use strict';

/**
 * Whose fault a refund / admin cancellation was: 'shop' or 'platform' (null = not said).
 * With 'shop' the shop pays Stripe's fee on the order even when it earned nothing on it
 * (services/payments/stripeFeeShopShare.js).
 */
const { addColumnIfMissing, removeColumnIfExists } = require('../utils/migrationHelpers');

module.exports = {
  async up(queryInterface, Sequelize) {
    await addColumnIfMissing(queryInterface, 'booking_refunds', 'faultBy', {
      type: Sequelize.STRING(10),
      allowNull: true,
    });
  },
  async down(queryInterface) {
    await removeColumnIfExists(queryInterface, 'booking_refunds', 'faultBy');
  },
};
