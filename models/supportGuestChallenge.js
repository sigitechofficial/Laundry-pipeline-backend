'use strict';
const { Model } = require('sequelize');

/** Website support without signing in: a one-time code emailed to the order's customer. */
module.exports = (sequelize, DataTypes) => {
  class supportGuestChallenge extends Model {
    static associate() {}
  }
  supportGuestChallenge.init(
    {
      publicId: { type: DataTypes.STRING(40), allowNull: false, unique: true },
      bookingId: { type: DataTypes.INTEGER, allowNull: false },
      customerId: { type: DataTypes.INTEGER, allowNull: false },
      email: { type: DataTypes.STRING(160), allowNull: false },
      codeHash: { type: DataTypes.STRING(128), allowNull: false },
      attempts: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      expiresAt: { type: DataTypes.DATE, allowNull: false },
      verifiedAt: { type: DataTypes.DATE, allowNull: true },
      ip: { type: DataTypes.STRING(64), allowNull: true },
    },
    { sequelize, modelName: 'supportGuestChallenge', tableName: 'support_guest_challenges' }
  );
  return supportGuestChallenge;
};
