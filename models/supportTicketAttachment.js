'use strict';
const { Model } = require('sequelize');

/** A photo on a ticket. Files live outside Public/; read through short-lived signed links only. */
module.exports = (sequelize, DataTypes) => {
  class supportTicketAttachment extends Model {
    static associate(models) {
      supportTicketAttachment.belongsTo(models.supportTicket, { foreignKey: 'ticketId', as: 'ticket' });
    }
  }
  supportTicketAttachment.init(
    {
      ticketId: { type: DataTypes.INTEGER, allowNull: false },
      messageId: { type: DataTypes.INTEGER, allowNull: true },
      channel: { type: DataTypes.STRING(10), allowNull: false },
      uploadedByType: { type: DataTypes.STRING(10), allowNull: false },
      uploadedById: { type: DataTypes.INTEGER, allowNull: true },
      storedName: { type: DataTypes.STRING(80), allowNull: false },
      originalName: { type: DataTypes.STRING(160), allowNull: true },
      mimeType: { type: DataTypes.STRING(60), allowNull: true },
      sizeBytes: { type: DataTypes.INTEGER, allowNull: true },
    },
    { sequelize, modelName: 'supportTicketAttachment', tableName: 'support_ticket_attachments' }
  );
  return supportTicketAttachment;
};
