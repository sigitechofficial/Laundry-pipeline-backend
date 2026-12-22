'use strict';
const { Model } = require('sequelize');

/** What happened to a referral or the Referral settings, and who did it. */
module.exports = (sequelize, DataTypes) => {
  class referralEvent extends Model {
    static associate() {}
  }

  referralEvent.init(
    {
      referralId: { type: DataTypes.INTEGER, allowNull: true },
      programId: { type: DataTypes.INTEGER, allowNull: true },
      action: { type: DataTypes.STRING(40), allowNull: false },
      actorType: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'system' },
      actorId: { type: DataTypes.INTEGER, allowNull: true },
      details: { type: DataTypes.TEXT, allowNull: true },
    },
    {
      sequelize,
      modelName: 'referralEvent',
      tableName: 'referral_events',
      updatedAt: false,
    }
  );

  return referralEvent;
};
