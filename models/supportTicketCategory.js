'use strict';
const { Model } = require('sequelize');

/** A problem type the customer (or shop) picks when reporting. Seeded; admins edit. */
module.exports = (sequelize, DataTypes) => {
  class supportTicketCategory extends Model {
    static associate() {}
  }
  supportTicketCategory.init(
    {
      code: { type: DataTypes.STRING(40), allowNull: false, unique: true },
      groupCode: { type: DataTypes.STRING(20), allowNull: false },
      audience: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'customer' },
      label: { type: DataTypes.STRING(120), allowNull: false },
      hint: { type: DataTypes.STRING(255), allowNull: true },
      priority: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'normal' },
      team: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'support' },
      needsOrder: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
      needsItems: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      minPhotos: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      windowKind: { type: DataTypes.STRING(10), allowNull: true },
      sortOrder: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
    },
    { sequelize, modelName: 'supportTicketCategory', tableName: 'support_ticket_categories' }
  );
  return supportTicketCategory;
};
