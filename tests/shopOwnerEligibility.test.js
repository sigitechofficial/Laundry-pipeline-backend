'use strict';
// node tests/shopOwnerEligibility.test.js
const assert = require('assert');
const { shopOwnerBlockReason } = require('../utils/shopOwnerEligibility');
const { sortAssignableShops } = require('../utils/shopOrderDistanceRank');

// Approved / legacy owners can take orders.
assert.strictEqual(shopOwnerBlockReason({ status: true, agentApprovalStatus: 'approved' }), null);
assert.strictEqual(shopOwnerBlockReason({ status: true, agentApprovalStatus: null }), null);
assert.strictEqual(shopOwnerBlockReason({ status: 1 }), null);

// New shop still in onboarding requests: not assignable.
assert.match(shopOwnerBlockReason({ status: true, agentApprovalStatus: 'pending' }), /Waiting for admin approval/);
assert.match(shopOwnerBlockReason({ status: false, agentApprovalStatus: 'pending' }), /Waiting for admin approval/);
assert.match(shopOwnerBlockReason({ status: true, agentApprovalStatus: 'rejected' }), /rejected/);
assert.match(shopOwnerBlockReason({ status: false, agentApprovalStatus: 'approved' }), /blocked/);
assert.match(shopOwnerBlockReason({ status: 0, agentApprovalStatus: 'approved' }), /blocked/);
assert.match(shopOwnerBlockReason(null), /not found/);
// Case-insensitive.
assert.match(shopOwnerBlockReason({ status: true, agentApprovalStatus: 'PENDING' }), /Waiting/);

// Assign list: a nearer pending shop goes below approved ones.
const sorted = sortAssignableShops([
  { laundryShopId: 1, shopName: 'New pending', distanceKm: 0.2, ownerApproved: false },
  { laundryShopId: 2, shopName: 'Approved far', distanceKm: 5 },
  { laundryShopId: 3, shopName: 'Approved near', distanceKm: 1, ownerApproved: true },
]).map((s) => s.laundryShopId);
assert.deepStrictEqual(sorted, [3, 2, 1]);

console.log('shopOwnerEligibility.test.js: all passed');
