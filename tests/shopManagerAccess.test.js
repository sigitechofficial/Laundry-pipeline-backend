'use strict';

/** Shop manager access: role preset, admin / owner switches, team limits (utils/shopAgentContext.js). */
const assert = require('assert');
const {
    getShopCapabilities,
    applyCapabilityOverrides,
    getRoleCapabilityCeiling,
} = require('../utils/shopAgentContext');

const manager = { id: 132, classifiedAsId: 1, roleId: 8, employeeOff: 44 };
const driver = { id: 131, classifiedAsId: 1, roleId: 6, employeeOff: 44 };
const owner = { id: 44, classifiedAsId: null };

// Manager preset: runs the shop's orders, no team / money / shop settings until turned on.
const m = getShopCapabilities(manager);
assert.strictEqual(m.canManageTeam, false);
assert.strictEqual(m.canManageFinance, false);
assert.strictEqual(m.canManageShopOps, false);
assert.strictEqual(m.canManageAutoAssign, false);
assert.strictEqual(m.canAcceptOrders, true);
assert.strictEqual(m.canAssignStaff, true);
assert.strictEqual(m.canAccessInvoice, true);
// …but the role allows team management, so the owner / admin can turn it on.
assert.strictEqual(getRoleCapabilityCeiling(manager).canManageTeam, true);
assert.strictEqual(getRoleCapabilityCeiling(manager).canManageFinance, false);

// Saved switches come back from MySQL / MariaDB as 1 / 0 (raw read): 1 means on.
const ceiling = getRoleCapabilityCeiling(manager);
const on = applyCapabilityOverrides(m, [
    { capabilityKey: 'canManageTeam', allowed: 1 },
    { capabilityKey: 'canAcceptOrders', allowed: 0 },
], ceiling);
assert.strictEqual(on.canManageTeam, true);
assert.strictEqual(on.canAcceptOrders, false);
assert.strictEqual(applyCapabilityOverrides(m, [{ capabilityKey: 'canManageTeam', allowed: true }], ceiling).canManageTeam, true);
assert.strictEqual(applyCapabilityOverrides(m, [{ capabilityKey: 'canManageTeam', allowed: '1' }], ceiling).canManageTeam, true);
// Never above the role: finance stays off even if a row says 1.
assert.strictEqual(applyCapabilityOverrides(m, [{ capabilityKey: 'canManageFinance', allowed: 1 }], ceiling).canManageFinance, false);

// Driver: pickup / delivery only; turning delivery off leaves pickup.
const d = getShopCapabilities(driver);
assert.strictEqual(d.canAcceptOrders, false);
const dOff = applyCapabilityOverrides(d, [{ capabilityKey: 'canRunAssignedDelivery', allowed: 0 }], getRoleCapabilityCeiling(driver));
assert.strictEqual(dOff.canRunAssignedDelivery, false);
assert.strictEqual(dOff.canRunAssignedJobs, true);

// Owner: everything.
assert.ok(Object.values(getShopCapabilities(owner)).every(Boolean));

console.log('shopManagerAccess.test.js: all passed');
process.exit(0);
