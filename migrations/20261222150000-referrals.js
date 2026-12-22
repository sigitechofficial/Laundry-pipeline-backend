'use strict';

/**
 * Refer a friend (docs/REFERRALS.md).
 *
 *   users.referralCode         each customer's own code (made on first use)
 *   promotions.systemKey       'referral' = a friend's offer made by Referral settings
 *   referral_programs          every saved version of the Referral settings
 *   customer_referrals         one row per friend: who invited them, their offer, reward
 *   referral_events            what happened, by whom (audit)
 *
 * Safe to run twice.
 */
const { tableExists } = require('../utils/migrationHelpers');

async function addColumnIfMissing(queryInterface, table, column, spec) {
  if (!(await tableExists(queryInterface, table))) return;
  const cols = await queryInterface.describeTable(table);
  if (!cols[column]) await queryInterface.addColumn(table, column, spec);
}

async function addIndexIfMissing(queryInterface, table, fields, options) {
  const existing = await queryInterface.showIndex(table);
  if (existing.some((i) => i.name === options.name)) return;
  await queryInterface.addIndex(table, fields, options);
}

module.exports = {
  async up(queryInterface, Sequelize) {
    await addColumnIfMissing(queryInterface, 'users', 'referralCode', {
      type: Sequelize.STRING(16),
      allowNull: true,
      defaultValue: null,
    });
    if (await tableExists(queryInterface, 'users')) {
      await addIndexIfMissing(queryInterface, 'users', ['referralCode'], { name: 'users_referral_code_unique', unique: true });
    }

    await addColumnIfMissing(queryInterface, 'promotions', 'systemKey', {
      type: Sequelize.STRING(32),
      allowNull: true,
      defaultValue: null,
    });

    if (!(await tableExists(queryInterface, 'referral_programs'))) {
      await queryInterface.createTable('referral_programs', {
        id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true, allowNull: false },
        isCurrent: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false },
        enabled: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false },
        friendDiscountMode: { type: Sequelize.STRING(8), allowNull: false, defaultValue: 'amount' },
        friendDiscountValue: { type: Sequelize.DECIMAL(10, 2), allowNull: false },
        friendMaxDiscount: { type: Sequelize.DECIMAL(10, 2), allowNull: true },
        friendMinOrder: { type: Sequelize.DECIMAL(10, 2), allowNull: true },
        friendValidDays: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 30 },
        rewardAmount: { type: Sequelize.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
        rewardMaxPerReferrer: { type: Sequelize.INTEGER, allowNull: true },
        rewardExpiryDays: { type: Sequelize.INTEGER, allowNull: true },
        currency: { type: Sequelize.STRING(3), allowNull: false },
        promotionId: { type: Sequelize.INTEGER, allowNull: true },
        createdBy: { type: Sequelize.INTEGER, allowNull: true },
        changeNote: { type: Sequelize.STRING(500), allowNull: true },
        createdAt: { type: Sequelize.DATE, allowNull: false },
        updatedAt: { type: Sequelize.DATE, allowNull: false },
      });
      await addIndexIfMissing(queryInterface, 'referral_programs', ['isCurrent'], { name: 'referral_programs_current' });
    }

    if (!(await tableExists(queryInterface, 'customer_referrals'))) {
      await queryInterface.createTable('customer_referrals', {
        id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true, allowNull: false },
        referrerId: { type: Sequelize.INTEGER, allowNull: false },
        refereeId: { type: Sequelize.INTEGER, allowNull: false },
        programId: { type: Sequelize.INTEGER, allowNull: false },
        promotionId: { type: Sequelize.INTEGER, allowNull: true },
        code: { type: Sequelize.STRING(16), allowNull: false },
        source: { type: Sequelize.STRING(16), allowNull: false },
        status: { type: Sequelize.STRING(16), allowNull: false, defaultValue: 'active' },
        riskFlags: { type: Sequelize.TEXT, allowNull: true },
        expiresAt: { type: Sequelize.DATE, allowNull: true },
        firstBookingId: { type: Sequelize.INTEGER, allowNull: true },
        rewardAmount: { type: Sequelize.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
        rewardStatus: { type: Sequelize.STRING(16), allowNull: false, defaultValue: 'waiting' },
        rewardNote: { type: Sequelize.STRING(255), allowNull: true },
        rewardEntryId: { type: Sequelize.INTEGER, allowNull: true },
        rewardedAt: { type: Sequelize.DATE, allowNull: true },
        rewardReversedAt: { type: Sequelize.DATE, allowNull: true },
        reviewedBy: { type: Sequelize.INTEGER, allowNull: true },
        reviewedAt: { type: Sequelize.DATE, allowNull: true },
        reviewNote: { type: Sequelize.STRING(500), allowNull: true },
        signupDeviceId: { type: Sequelize.STRING(36), allowNull: true },
        createdAt: { type: Sequelize.DATE, allowNull: false },
        updatedAt: { type: Sequelize.DATE, allowNull: false },
      });
      await addIndexIfMissing(queryInterface, 'customer_referrals', ['refereeId'], { name: 'customer_referrals_referee_unique', unique: true });
      await addIndexIfMissing(queryInterface, 'customer_referrals', ['referrerId'], { name: 'customer_referrals_referrer' });
      await addIndexIfMissing(queryInterface, 'customer_referrals', ['status', 'rewardStatus'], { name: 'customer_referrals_status' });
      await addIndexIfMissing(queryInterface, 'customer_referrals', ['createdAt'], { name: 'customer_referrals_created' });
    }

    if (!(await tableExists(queryInterface, 'referral_events'))) {
      await queryInterface.createTable('referral_events', {
        id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true, allowNull: false },
        referralId: { type: Sequelize.INTEGER, allowNull: true },
        programId: { type: Sequelize.INTEGER, allowNull: true },
        action: { type: Sequelize.STRING(40), allowNull: false },
        actorType: { type: Sequelize.STRING(16), allowNull: false, defaultValue: 'system' },
        actorId: { type: Sequelize.INTEGER, allowNull: true },
        details: { type: Sequelize.TEXT, allowNull: true },
        createdAt: { type: Sequelize.DATE, allowNull: false },
      });
      await addIndexIfMissing(queryInterface, 'referral_events', ['referralId'], { name: 'referral_events_referral' });
      await addIndexIfMissing(queryInterface, 'referral_events', ['programId'], { name: 'referral_events_program' });
    }
  },

  async down(queryInterface) {
    for (const table of ['referral_events', 'customer_referrals', 'referral_programs']) {
      if (await tableExists(queryInterface, table)) await queryInterface.dropTable(table);
    }
    if (await tableExists(queryInterface, 'promotions')) {
      const cols = await queryInterface.describeTable('promotions');
      if (cols.systemKey) await queryInterface.removeColumn('promotions', 'systemKey');
    }
    if (await tableExists(queryInterface, 'users')) {
      const cols = await queryInterface.describeTable('users');
      if (cols.referralCode) {
        const idx = await queryInterface.showIndex('users');
        if (idx.some((i) => i.name === 'users_referral_code_unique')) await queryInterface.removeIndex('users', 'users_referral_code_unique');
        await queryInterface.removeColumn('users', 'referralCode');
      }
    }
  },
};
