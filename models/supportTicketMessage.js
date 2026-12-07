'use strict';
const { Model } = require('sequelize');

/** A message on a ticket. channel: customer (customer app) | shop (shop app) | internal (staff only). */
module.exports = (sequelize, DataTypes) => {
  class supportTicketMessage extends Model {
    static associate(models) {
      supportTicketMessage.belongsTo(models.supportTicket, { foreignKey: 'ticketId', as: 'ticket' });
      supportTicketMessage.hasMany(models.supportTicketAttachment, { foreignKey: 'messageId', as: 'attachments' });
    }
  }
  supportTicketMessage.init(
    {
      ticketId: { type: DataTypes.INTEGER, allowNull: false },
      channel: { type: DataTypes.STRING(10), allowNull: false },
      senderType: { type: DataTypes.STRING(10), allowNull: false },
      senderId: { type: DataTypes.INTEGER, allowNull: true },
      senderName: { type: DataTypes.STRING(120), allowNull: true },
      body: { type: DataTypes.TEXT, allowNull: false },
      isAuto: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    },
    { sequelize, modelName: 'supportTicketMessage', tableName: 'support_ticket_messages' }
  );
  return supportTicketMessage;
};
