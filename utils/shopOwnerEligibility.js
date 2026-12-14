'use strict';

/**
 * Can this shop owner be given orders? Same rule as the order broadcast
 * (services/Customer/customerOrderService.js): the owner account must not be
 * blocked and its registration must be approved by an admin.
 *
 * `agentApprovalStatus` is 'pending' | 'approved' | 'rejected' (null on very old
 * rows = approved, as the column default).
 *
 * @param {{ status?: boolean|number|null, agentApprovalStatus?: string|null }|null|undefined} owner
 * @returns {string|null} why not (shown to admins), or null when the shop can take orders
 */
function shopOwnerBlockReason(owner) {
    if (!owner) return 'Shop owner account not found';
    const approval = owner.agentApprovalStatus
        ? String(owner.agentApprovalStatus).toLowerCase()
        : 'approved';
    if (approval === 'pending') return 'Waiting for admin approval (onboarding request)';
    if (approval === 'rejected') return 'Shop registration was rejected';
    if (owner.status === false || owner.status === 0) return 'Shop owner account is blocked';
    return null;
}

/** Owner attributes the check needs. */
const SHOP_OWNER_ELIGIBILITY_ATTRIBUTES = ['id', 'status', 'agentApprovalStatus'];

module.exports = { shopOwnerBlockReason, SHOP_OWNER_ELIGIBILITY_ATTRIBUTES };
