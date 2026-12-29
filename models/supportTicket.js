'use strict';
const { Model } = require('sequelize');
const { jsonColumn } = require('../utils/jsonColumn');

/** One support ticket. See migrations/20261207100000-support-tickets.js. */
module.exports = (sequelize, DataTypes) => {
  class supportTicket extends Model {
    static associate(models) {
      supportTicket.belongsTo(models.supportTicketCategory, { foreignKey: 'categoryId', as: 'category' });
      supportTicket.belongsTo(models.users, { foreignKey: 'customerId', as: 'customer', constraints: false });
      supportTicket.belongsTo(models.users, { foreignKey: 'shopUserId', as: 'shopOwner', constraints: false });
      supportTicket.belongsTo(models.users, { foreignKey: 'assignedAdminId', as: 'assignee', constraints: false });
      supportTicket.belongsTo(models.booking, { foreignKey: 'bookingId', as: 'booking', constraints: false });
      supportTicket.hasMany(models.supportTicketMessage, { foreignKey: 'ticketId', as: 'messages' });
      supportTicket.hasMany(models.supportTicketAttachment, { foreignKey: 'ticketId', as: 'attachments' });
      supportTicket.hasMany(models.supportTicketEvent, { foreignKey: 'ticketId', as: 'events' });
    }
  }
  supportTicket.init(
    {
      ticketNumber: { type: DataTypes.STRING(20), allowNull: true, unique: true },
      raisedBy: { type: DataTypes.STRING(10), allowNull: false },
      source: { type: DataTypes.STRING(12), allowNull: false },
      // The shop person who wrote it (raisedBy 'shop'): owner, manager or driver.
      raisedByUserId: { type: DataTypes.INTEGER, allowNull: true },
      raisedByName: { type: DataTypes.STRING(120), allowNull: true },
      raisedByRole: { type: DataTypes.STRING(10), allowNull: true },
      customerId: { type: DataTypes.INTEGER, allowNull: true },
      bookingId: { type: DataTypes.INTEGER, allowNull: true },
      orderTrackId: { type: DataTypes.STRING(64), allowNull: true },
      laundryShopId: { type: DataTypes.INTEGER, allowNull: true },
      shopUserId: { type: DataTypes.INTEGER, allowNull: true },
      zoneId: { type: DataTypes.INTEGER, allowNull: true },
      categoryId: { type: DataTypes.INTEGER, allowNull: false },
      categoryCode: { type: DataTypes.STRING(40), allowNull: false },
      subject: { type: DataTypes.STRING(160), allowNull: false },
      description: { type: DataTypes.TEXT, allowNull: false },
      items: jsonColumn(DataTypes, 'items', { allowNull: true }),
      priority: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'normal' },
      status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'new' },
      manualReview: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      manualReviewReason: { type: DataTypes.STRING(255), allowNull: true },
      assignedAdminId: { type: DataTypes.INTEGER, allowNull: true },
      contactPreference: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'app' },
      contactTime: { type: DataTypes.STRING(80), allowNull: true },
      guestEmail: { type: DataTypes.STRING(160), allowNull: true },
      appVersion: { type: DataTypes.STRING(40), allowNull: true },
      deviceInfo: { type: DataTypes.STRING(160), allowNull: true },
      shopAskedAt: { type: DataTypes.DATE, allowNull: true },
      shopAnsweredAt: { type: DataTypes.DATE, allowNull: true },
      firstRespondedAt: { type: DataTypes.DATE, allowNull: true },
      lastMessageAt: { type: DataTypes.DATE, allowNull: true },
      customerUnread: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      shopUnread: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      adminUnread: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      resolvedAt: { type: DataTypes.DATE, allowNull: true },
      resolutionNote: { type: DataTypes.STRING(1000), allowNull: true },
      closedAt: { type: DataTypes.DATE, allowNull: true },
      // The customer or shop wrote and support has not answered them yet (services/support/supportProgress.js).
      awaitingReplySince: { type: DataTypes.DATE, allowNull: true },
      // What the person who raised it said: it is sorted, and how we did (1-5).
      confirmedAt: { type: DataTypes.DATE, allowNull: true },
      rating: { type: DataTypes.TINYINT, allowNull: true },
      ratingComment: { type: DataTypes.STRING(500), allowNull: true },
      ratedAt: { type: DataTypes.DATE, allowNull: true },
    },
    { sequelize, modelName: 'supportTicket', tableName: 'support_tickets' }
  );
  return supportTicket;
};
