'use strict';
const { Model } = require('sequelize');

/** Audit log of a ticket. Rows are only inserted: never updated or deleted. */
module.exports = (sequelize, DataTypes) => {
  class supportTicketEvent extends Model {
    static associate(models) {
      supportTicketEvent.belongsTo(models.supportTicket, { foreignKey: 'ticketId', as: 'ticket' });
    }
  }
  supportTicketEvent.init(
    {
      ticketId: { type: DataTypes.INTEGER, allowNull: false },
      // created | viewed | assigned | status | priority | category | message | shop_asked | shop_answered | attachment | reopened
      action: { type: DataTypes.STRING(32), allowNull: false },
      actorType: { type: DataTypes.STRING(10), allowNull: true },
      actorId: { type: DataTypes.INTEGER, allowNull: true },
      actorName: { type: DataTypes.STRING(120), allowNull: true },
      fromValue: { type: DataTypes.STRING(120), allowNull: true },
      toValue: { type: DataTypes.STRING(120), allowNull: true },
      note: { type: DataTypes.STRING(1000), allowNull: true },
    },
    { sequelize, modelName: 'supportTicketEvent', tableName: 'support_ticket_events' }
  );
  return supportTicketEvent;
};
