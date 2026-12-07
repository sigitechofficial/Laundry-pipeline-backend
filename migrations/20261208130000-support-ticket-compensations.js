'use strict';

/**
 * support_ticket_compensations: everything given to a customer or a shop from a support
 * ticket (refund, account credit, coupon, shop credit), who paid it (shop / platform split),
 * the rows it created elsewhere (refund, credit entry, settlement adjustment, promotion and
 * coupon code), the admin and a note. Rows are only inserted, then marked done / partial.
 *
 * `details` is TEXT holding JSON (coupon settings, money flow): live runs MariaDB, where JSON
 * columns come back as text.
 */
const { tableExists } = require('../utils/migrationHelpers');

const TABLE = 'support_ticket_compensations';

module.exports = {
  async up(queryInterface, Sequelize) {
    if (await tableExists(queryInterface, TABLE)) return;
    await queryInterface.createTable(TABLE, {
      id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true, allowNull: false },
      ticketId: { type: Sequelize.INTEGER, allowNull: false },
      recipientType: { type: Sequelize.STRING(10), allowNull: false }, // customer | shop
      recipientId: { type: Sequelize.INTEGER, allowNull: true }, // customer user id | shop owner user id
      kind: { type: Sequelize.STRING(20), allowNull: false }, // refund_card | refund_cash | credit | coupon | shop_credit
      amount: { type: Sequelize.DECIMAL(10, 2), allowNull: true }, // null for a % coupon
      currency: { type: Sequelize.STRING(3), allowNull: true },
      payer: { type: Sequelize.STRING(10), allowNull: false, defaultValue: 'platform' }, // shop | platform | both
      shopShare: { type: Sequelize.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
      platformShare: { type: Sequelize.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
      shopSharePercent: { type: Sequelize.DECIMAL(5, 2), allowNull: true }, // coupons: shop's % of each discount
      shopUserId: { type: Sequelize.INTEGER, allowNull: true }, // shop that pays (or gets) the shop part
      bookingId: { type: Sequelize.INTEGER, allowNull: true },
      couponCode: { type: Sequelize.STRING(50), allowNull: true },
      couponCodeId: { type: Sequelize.INTEGER, allowNull: true },
      promotionId: { type: Sequelize.INTEGER, allowNull: true },
      refundId: { type: Sequelize.INTEGER, allowNull: true },
      creditEntryId: { type: Sequelize.INTEGER, allowNull: true },
      settlementAdjustmentId: { type: Sequelize.INTEGER, allowNull: true },
      details: { type: Sequelize.TEXT, allowNull: true },
      note: { type: Sequelize.STRING(500), allowNull: true },
      adminId: { type: Sequelize.INTEGER, allowNull: true },
      adminName: { type: Sequelize.STRING(120), allowNull: true },
      status: { type: Sequelize.STRING(10), allowNull: false, defaultValue: 'pending' }, // pending | done | partial | failed
      error: { type: Sequelize.STRING(500), allowNull: true },
      idempotencyKey: { type: Sequelize.STRING(120), allowNull: true, unique: true },
      createdAt: { type: Sequelize.DATE, allowNull: false },
      updatedAt: { type: Sequelize.DATE, allowNull: false },
    });
    await queryInterface.addIndex(TABLE, ['ticketId', 'id'], { name: 'support_ticket_compensations_ticket' });
    await queryInterface.addIndex(TABLE, ['couponCodeId'], { name: 'support_ticket_compensations_coupon' });
  },

  async down(queryInterface) {
    if (await tableExists(queryInterface, TABLE)) await queryInterface.dropTable(TABLE);
  },
};
