'use strict';
const { Model } = require('sequelize');
module.exports = (sequelize, DataTypes) => {
  class FAQ extends Model {
    /**
     * Helper method for defining associations.
     * This method is not a part of Sequelize lifecycle.
     * The `models/index` file will call this method automatically.
     */
    static associate(models) {
      // define association here if needed
    }
  }
  FAQ.init({
    question: {
      type: DataTypes.STRING,
      allowNull: false
    },
    icon: {
      type: DataTypes.STRING,
      allowNull: true
    },
    answer: {
      type: DataTypes.TEXT,
      allowNull: false
    },
    // Who reads it: customer (customer app and website), shop (shop app: owners, managers,
    // drivers) or all.
    audience: {
      type: DataTypes.STRING(10),
      allowNull: false,
      defaultValue: 'customer'
    },
    status: {
      type: DataTypes.BOOLEAN,
      allowNull: false,
      defaultValue: true
    }
  }, {
    sequelize,
    modelName: 'FAQ',
    paranoid: true
  });
  return FAQ;
};

