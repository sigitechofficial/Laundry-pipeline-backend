'use strict';
const { Model } = require('sequelize');

module.exports = (sequelize, DataTypes) => {
  /** The current store release of one app on one platform (services/app/appReleaseService.js). */
  class appRelease extends Model {}
  appRelease.init({
    app: { type: DataTypes.STRING(16), allowNull: false },           // customer | agent
    platform: { type: DataTypes.STRING(16), allowNull: false },      // android | ios
    latestVersion: { type: DataTypes.STRING(32), allowNull: true },  // older → "Update available"
    minimumVersion: { type: DataTypes.STRING(32), allowNull: true }, // older → must update
    storeUrl: { type: DataTypes.STRING(255), allowNull: false },
    message: { type: DataTypes.STRING(300), allowNull: true },
    notifiedVersion: { type: DataTypes.STRING(32), allowNull: true },
    notifiedAt: { type: DataTypes.DATE, allowNull: true },
  }, {
    sequelize,
    modelName: 'appRelease',
    tableName: 'appReleases',
  });
  return appRelease;
};
