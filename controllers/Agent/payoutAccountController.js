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
const { getConnectBankSummary, createBankManageLink } = require('../../services/Agent/payoutBankSummary');

const myShopPayoutAccount = async (req) => {
    const shopOwnerId = shopAgentIdFromReq(req);
    if (!shopOwnerId) throw new UnauthorizedError('Sign in as the shop owner to see payout details');

    const biz = await bussinessInformation.findOne({
        where: { agentId: shopOwnerId },
        attributes: ['id'],
        order: [['id', 'ASC']],
    });
    if (!biz) throw new NotFoundError('Business information not found for this shop');

    return agentWithdrawalService.getShopPayoutAccount(biz.id);
};

const getMyPayoutAccount = async (req, res) => {
    const account = await myShopPayoutAccount(req);
    const bank = await getConnectBankSummary(account.connectAccountId);
    return ResponseHelper.success(res, 'Payout account', { ...account, bank });
};

/**
 * GET /agent/payoutAccount/manageLink — where "Change bank account" goes.
 * A shop that finished Stripe onboarding gets a one-time Stripe Express
 * Dashboard link (bank can be changed there). Otherwise url is null and the
 * app opens the existing onboarding link, which is left unchanged.
 */
const getMyPayoutManageLink = async (req, res) => {
    const account = await myShopPayoutAccount(req);
    const url = await createBankManageLink(account.connectAccountId);
    return ResponseHelper.success(res, url ? 'Stripe dashboard link' : 'Use Stripe onboarding', {
        url,
        kind: url ? 'dashboard' : 'onboarding',
    });
};

module.exports = { getMyPayoutAccount, getMyPayoutManageLink };
