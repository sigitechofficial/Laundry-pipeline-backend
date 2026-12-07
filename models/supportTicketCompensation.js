'use strict';
const { Model } = require('sequelize');

/**
 * Compensation given from a support ticket (see services/support/supportCompensationRules.js
 * for the kinds and the money flow). `details` is TEXT with JSON, read through detailsJson.
 */
module.exports = (sequelize, DataTypes) => {
  class supportTicketCompensation extends Model {
    static associate(models) {
      supportTicketCompensation.belongsTo(models.supportTicket, { foreignKey: 'ticketId', as: 'ticket' });
    }

    get detailsJson() {
      const raw = this.getDataValue('details');
      if (!raw) return {};
      try {
        return typeof raw === 'string' ? JSON.parse(raw) : raw;
      } catch (_) {
        return {};
      }
    }
  }
  supportTicketCompensation.init(
    {
      ticketId: { type: DataTypes.INTEGER, allowNull: false },
      recipientType: { type: DataTypes.STRING(10), allowNull: false },
      recipientId: { type: DataTypes.INTEGER, allowNull: true },
      kind: { type: DataTypes.STRING(20), allowNull: false },
      amount: { type: DataTypes.DECIMAL(10, 2), allowNull: true },
      currency: { type: DataTypes.STRING(3), allowNull: true },
      payer: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'platform' },
      shopShare: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
      platformShare: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
      shopSharePercent: { type: DataTypes.DECIMAL(5, 2), allowNull: true },
      shopUserId: { type: DataTypes.INTEGER, allowNull: true },
      bookingId: { type: DataTypes.INTEGER, allowNull: true },
      couponCode: { type: DataTypes.STRING(50), allowNull: true },
      couponCodeId: { type: DataTypes.INTEGER, allowNull: true },
      promotionId: { type: DataTypes.INTEGER, allowNull: true },
      refundId: { type: DataTypes.INTEGER, allowNull: true },
      creditEntryId: { type: DataTypes.INTEGER, allowNull: true },
      settlementAdjustmentId: { type: DataTypes.INTEGER, allowNull: true },
      details: { type: DataTypes.TEXT, allowNull: true },
      note: { type: DataTypes.STRING(500), allowNull: true },
      adminId: { type: DataTypes.INTEGER, allowNull: true },
      adminName: { type: DataTypes.STRING(120), allowNull: true },
      status: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'pending' },
      error: { type: DataTypes.STRING(500), allowNull: true },
      idempotencyKey: { type: DataTypes.STRING(120), allowNull: true },
    },
    { sequelize, modelName: 'supportTicketCompensation', tableName: 'support_ticket_compensations' }
  );
  return supportTicketCompensation;
};
