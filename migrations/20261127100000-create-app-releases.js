'use strict';

/**
 * appReleases: the current store release of each app per platform, which the apps
 * compare against to show "Update available" (latestVersion) or block until updated
 * (minimumVersion). Set in admin (Send notifications → App updates); empty versions
 * mean no prompt. The store links are filled in for the four store listings.
 */
const TABLE = 'appReleases';

const ROWS = [
  { app: 'customer', platform: 'android', storeUrl: 'https://play.google.com/store/apps/details?id=com.sigitechnologies.laundarycustomer' },
  { app: 'customer', platform: 'ios', storeUrl: 'https://apps.apple.com/gb/app/just-drycleans/id6761721424' },
  { app: 'agent', platform: 'android', storeUrl: 'https://play.google.com/store/apps/details?id=com.sigitechnologies.laundryagentapp' },
  { app: 'agent', platform: 'ios', storeUrl: 'https://apps.apple.com/gb/app/just-drycleans-agent/id6761716776' },
];

module.exports = {
  async up(queryInterface, Sequelize) {
    const tables = await queryInterface.showAllTables();
    const exists = tables.map((t) => (typeof t === 'string' ? t : t.tableName)).includes(TABLE);
    if (!exists) {
      await queryInterface.createTable(TABLE, {
        id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true, allowNull: false },
        app: { type: Sequelize.STRING(16), allowNull: false },
        platform: { type: Sequelize.STRING(16), allowNull: false },
        latestVersion: { type: Sequelize.STRING(32), allowNull: true },
        minimumVersion: { type: Sequelize.STRING(32), allowNull: true },
        storeUrl: { type: Sequelize.STRING(255), allowNull: false },
        message: { type: Sequelize.STRING(300), allowNull: true },
        notifiedVersion: { type: Sequelize.STRING(32), allowNull: true },
        notifiedAt: { type: Sequelize.DATE, allowNull: true },
        createdAt: { type: Sequelize.DATE, allowNull: false },
        updatedAt: { type: Sequelize.DATE, allowNull: false },
      });
      await queryInterface.addIndex(TABLE, ['app', 'platform'], { unique: true, name: 'appReleases_app_platform' });
    }
    const now = new Date();
    for (const row of ROWS) {
      const [[{ cnt }]] = await queryInterface.sequelize.query(
        `SELECT COUNT(*) AS cnt FROM ${TABLE} WHERE app = :app AND platform = :platform`,
        { replacements: row }
      );
      if (Number(cnt) === 0) {
        await queryInterface.bulkInsert(TABLE, [{ ...row, createdAt: now, updatedAt: now }]);
      }
    }
  },

  async down(queryInterface) {
    await queryInterface.dropTable(TABLE);
  },
};
