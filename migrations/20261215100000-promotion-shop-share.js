'use strict';

const { addColumnIfMissing, removeColumnIfExists } = require('../utils/migrationHelpers');

/**
 * Who pays a promotion's discount (runtime setting promotionShopSharePercent).
 *
 * bookings.appliedPromoShopSharePercent   the shop's % of promotion discounts, frozen with the
 *                                         other rates when the shop accepts (null on orders
 *                                         accepted before this: the platform paid all of it)
 * billingDetails.promotionShopShare       £ of this bill's promotion discount the shop pays
 *                                         (taken off its earning); the rest is the platform's
 */
module.exports = {
  async up(queryInterface, Sequelize) {
    await addColumnIfMissing(queryInterface, 'bookings', 'appliedPromoShopSharePercent', {
      type: Sequelize.DECIMAL(5, 2),
      allowNull: true,
    });
    await addColumnIfMissing(queryInterface, 'billingDetails', 'promotionShopShare', {
      type: Sequelize.DECIMAL(10, 2),
      allowNull: true,
    });
  },
  async down(queryInterface) {
    await removeColumnIfExists(queryInterface, 'billingDetails', 'promotionShopShare');
    await removeColumnIfExists(queryInterface, 'bookings', 'appliedPromoShopSharePercent');
  },
};
