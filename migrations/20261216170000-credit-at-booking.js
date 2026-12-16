'use strict';

/**
 * Customer credit used at booking (docs/CREDIT_AT_BOOKING.md).
 *
 * A card order pays the minimum order + service fee + tip at booking. The customer's credit
 * now pays its part of that first, and only the rest is held on the card.
 *
 * 1. customer_credit_entries.purpose: what a SPEND paid for.
 *    INVOICE = a discount on the bill (as before); PREPAID = part of the booking payment.
 * 2. billingDetails.creditAtBooking: the part of "paid at booking" that was credit, 0 otherwise.
 * 3. booking_refunds.creditReturned: booking credit given back with a full refund (next to the
 *    card / cash `amount`), and channel 'credit' for an order that only credit paid for.
 */
const { addColumnIfMissing, removeColumnIfExists } = require('../utils/migrationHelpers');

module.exports = {
  async up(queryInterface, Sequelize) {
    await addColumnIfMissing(queryInterface, 'customer_credit_entries', 'purpose', {
      type: Sequelize.STRING(16),
      allowNull: false,
      defaultValue: 'INVOICE',
    });
    await addColumnIfMissing(queryInterface, 'billingDetails', 'creditAtBooking', {
      type: Sequelize.DECIMAL(10, 2),
      allowNull: false,
      defaultValue: 0,
    });
    await addColumnIfMissing(queryInterface, 'booking_refunds', 'creditReturned', {
      type: Sequelize.DECIMAL(10, 2),
      allowNull: false,
      defaultValue: 0,
    });
    await queryInterface.changeColumn('booking_refunds', 'channel', {
      type: Sequelize.ENUM('card', 'cash', 'mixed', 'credit'),
      allowNull: false,
      defaultValue: 'card',
    });
  },

  async down(queryInterface) {
    // The channel keeps its extra value: rows may use it.
    await removeColumnIfExists(queryInterface, 'booking_refunds', 'creditReturned');
    await removeColumnIfExists(queryInterface, 'billingDetails', 'creditAtBooking');
    await removeColumnIfExists(queryInterface, 'customer_credit_entries', 'purpose');
  },
};
