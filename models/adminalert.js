'use strict';

const { Model } = require('sequelize');

/** An alert for one admin, shown under the panel's bell. */
module.exports = (sequelize, DataTypes) => {
    class adminAlert extends Model {
        static associate(models) {
            adminAlert.belongsTo(models.users, { foreignKey: 'adminUserId', as: 'adminUser' });
        }
    }

    adminAlert.init(
        {
            adminUserId: { type: DataTypes.INTEGER, allowNull: false },
            alertType: { type: DataTypes.STRING(64), allowNull: false },
            priority: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'normal' },
            title: { type: DataTypes.STRING(150), allowNull: false },
            body: { type: DataTypes.STRING(500), allowNull: true },
            bookingId: { type: DataTypes.INTEGER, allowNull: true },
            ticketId: { type: DataTypes.INTEGER, allowNull: true },
            readAt: { type: DataTypes.DATE, allowNull: true },
        },
        { sequelize, modelName: 'adminAlert', tableName: 'admin_alerts' }
    );

    return adminAlert;
};
