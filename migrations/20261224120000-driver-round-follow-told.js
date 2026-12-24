'use strict';

/**
 * driver_round_stops.followToldAt: when the customer was told they can watch the van while a
 * stop is still before theirs (runtime setting driverRoundVanStops), so they are told once.
 */
const { addColumnIfMissing, columnExists } = require('../utils/migrationHelpers');

const TABLE = 'driver_round_stops';

module.exports = {
  async up(queryInterface, Sequelize) {
    await addColumnIfMissing(queryInterface, TABLE, 'followToldAt', { type: Sequelize.DATE, allowNull: true });
  },

  async down(queryInterface) {
    if (await columnExists(queryInterface, TABLE, 'followToldAt')) {
      await queryInterface.removeColumn(TABLE, 'followToldAt');
    }
  },
};
