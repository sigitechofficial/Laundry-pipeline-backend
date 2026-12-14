'use strict';
const {
  Model
} = require('sequelize');
module.exports = (sequelize, DataTypes) => {
  class OnHoldConfirmation extends Model {
    /**
     * Helper method for defining associations.
     * This method is not a part of Sequelize lifecycle.
     * The `models/index` file will call this method automatically.
     */
    static associate(models) {
      // define association here
    }
  }
  OnHoldConfirmation.init({
    onHoldImg: {
      type: DataTypes.STRING,
      allowNull: true
    },
    noOfItems: {
      type: DataTypes.INTEGER,
      allowNull: true
    },
    description: {
      type: DataTypes.STRING,
      allowNull: true
    },
    customerResponse:{
      type:DataTypes.BOOLEAN,
      defaultValue:false
    },
    deleted:{
      type:DataTypes.BOOLEAN,
      defaultValue:false
    },
    // Why the customer wants it returned uncleaned (utils/onHoldReturnReasons.js).
    returnReasonCode: {
      type: DataTypes.STRING(32),
      allowNull: true,
    },
    responseConformation:{
      type:DataTypes.BOOLEAN,
      defaultValue:false,
    },
    customerNote: {
      type: DataTypes.TEXT,
      allowNull: true,
      comment: "What the customer wrote when answering (kept apart from the shop's description)"
    },
    respondedAt: {
      type: DataTypes.DATE,
      allowNull: true,
      comment: 'When the customer answered this item'
    },
    // Which invoice line the hold is about (migration 20261205100000-onhold-line-target).
    targetServiceRowId: { type: DataTypes.INTEGER, allowNull: true },
    targetLineNum: { type: DataTypes.INTEGER, allowNull: true },
    targetSignature: { type: DataTypes.TEXT, allowNull: true },
    targetRepairItemId: { type: DataTypes.INTEGER, allowNull: true },
    targetChosenBy: { type: DataTypes.STRING(16), allowNull: true },
    removeAddOnIds: { type: DataTypes.TEXT, allowNull: true },
    // Which piece of that line, 1-based (migration 20261208100000-addon-pieces).
    targetPieceNo: { type: DataTypes.INTEGER, allowNull: true },
    // What a "don't clean" answer took off the bill (migration 20261209120000-onhold-removal-record).
    removedPieces: { type: DataTypes.INTEGER, allowNull: true },
    removedAmount: { type: DataTypes.DECIMAL(10, 2), allowNull: true },
    removedDetail: { type: DataTypes.TEXT, allowNull: true },
    resolvedAt: {
      type: DataTypes.DATE,
      allowNull: true,
      comment: 'When the shop finished the hold and the order went back to processing'
    }
  }, {
    sequelize,
    modelName: 'OnHoldConfirmation',
  });
  return OnHoldConfirmation;
};