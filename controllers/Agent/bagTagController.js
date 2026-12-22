'use strict';

const ResponseHelper = require('../../utils/responseHelper');
const { scanBagTag } = require('../../services/Agent/bagTagScanService');
const {
    resolveShopAgentId,
    resolveActorUserId,
    attachEffectiveShopAgentContext,
} = require('../../utils/shopAgentContext');

function canViewBoard(req) {
    const caps = req.capabilities || {};
    return (
        caps.canViewShopOrders === true ||
        caps.canAssignStaff === true ||
        caps.canAcceptOrders === true ||
        req.isShopOwner === true ||
        req.isShopManager === true
    );
}

/** GET /agent/scanTag?code= — see services/Agent/bagTagScanService.js */
exports.scanTag = async (req, res) => {
    await attachEffectiveShopAgentContext(req);
    const data = await scanBagTag({
        code: req.query?.code,
        req,
        shopAgentId: req.shopAgentId ?? resolveShopAgentId(req.user),
        actorId: req.actorUserId ?? resolveActorUserId(req.user),
        canViewBoard: canViewBoard(req),
    });
    return ResponseHelper.success(res, data.message, data);
};
