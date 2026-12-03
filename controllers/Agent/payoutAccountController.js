'use strict';

/**
 * GET /agent/payoutAccount — the signed-in owner's own shop payout account:
 * Stripe Connect status (the same read the admin shop page uses) plus a
 * read-only summary of the bank added in Stripe onboarding.
 * The shop always comes from the session, never from the request.
 */

const ResponseHelper = require('../../utils/responseHelper');
const { shopAgentIdFromReq } = require('../../utils/shopAgentContext');
const { bussinessInformation } = require('../../models');
const { NotFoundError, UnauthorizedError } = require('../../middlewares/universalErrorHandler');
const agentWithdrawalService = require('../../services/Agent/agentWithdrawalService');
const { getConnectBankSummary } = require('../../services/Agent/payoutBankSummary');

const getMyPayoutAccount = async (req, res) => {
    const shopOwnerId = shopAgentIdFromReq(req);
    if (!shopOwnerId) throw new UnauthorizedError('Sign in as the shop owner to see payout details');

    const biz = await bussinessInformation.findOne({
        where: { agentId: shopOwnerId },
        attributes: ['id'],
        order: [['id', 'ASC']],
    });
    if (!biz) throw new NotFoundError('Business information not found for this shop');

    const account = await agentWithdrawalService.getShopPayoutAccount(biz.id);
    const bank = await getConnectBankSummary(account.connectAccountId);
    return ResponseHelper.success(res, 'Payout account', { ...account, bank });
};

module.exports = { getMyPayoutAccount };
