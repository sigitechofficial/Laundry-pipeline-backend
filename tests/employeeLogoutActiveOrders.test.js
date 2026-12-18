'use strict';

// Logout / close-shop check: a shop employee only answers for the jobs
// assigned to them, the shop owner for every active order of the shop.
const assert = require('assert');
const path = require('path');
const { Op } = require('sequelize');

let lastWhere = null;
const modelsPath = path.join(__dirname, '..', 'models', 'index.js');
require.cache[modelsPath] = {
    id: modelsPath,
    filename: modelsPath,
    loaded: true,
    exports: {
        booking: {
            count: async ({ where }) => { lastWhere = where; return 0; },
            findAll: async ({ where }) => { lastWhere = where; return []; },
        },
        addressDb: { findOne: async () => ({ id: 7 }) },
    },
};

const {
    activeOrdersWhere,
    countActiveAssignedOrders,
    listActiveAssignedOrders,
    AGENT_ACTIVE_ORDER_STATUSES,
} = require('../utils/agentActiveOrders');

(async () => {
    // Owner: the whole shop.
    const owner = activeOrdersWhere(7, null);
    assert.deepStrictEqual(owner, {
        laundryShopId: 7,
        bookingStatusId: { [Op.in]: AGENT_ACTIVE_ORDER_STATUSES },
    });

    // Employee: only their pickup leg (3-7) or delivery leg (12-16).
    const staff = activeOrdersWhere(7, 40);
    assert.strictEqual(staff.laundryShopId, 7);
    assert.strictEqual(staff.bookingStatusId, undefined, 'no shop-wide status filter');
    assert.deepStrictEqual(staff[Op.or], [
        { driverId: 40, bookingStatusId: { [Op.in]: [3, 4, 5, 6, 7] } },
        { deliveryDriverId: 40, bookingStatusId: { [Op.in]: [12, 13, 14, 15, 16] } },
    ]);

    // A bad staff id never widens to the whole shop by accident in callers:
    // the helper treats it as "no staff filter", so the controller returns 0 itself.
    assert.deepStrictEqual(activeOrdersWhere(7, 'abc'), owner);

    await countActiveAssignedOrders(36, null, { staffUserId: 40 });
    assert.strictEqual(lastWhere[Op.or].length, 2, 'count uses the staff filter');
    await listActiveAssignedOrders(36, null, 50, { staffUserId: 40 });
    assert.strictEqual(lastWhere[Op.or].length, 2, 'list uses the staff filter');
    await countActiveAssignedOrders(36);
    assert.deepStrictEqual(lastWhere, owner, 'owner count unchanged');

    console.log('employeeLogoutActiveOrders: all passed');
})().catch((e) => { console.error(e); process.exit(1); });
