'use strict';

/**
 * Admin assign must follow the broadcast rule: a shop gets an order only when
 * it offers every service on it (utils/shopServiceCoverage.js).
 *   node tests/shopServiceCoverage.test.js
 */

const assert = require('assert');
const { coverageForBooking, joinNames } = require('../utils/shopServiceCoverage');
const { sortAssignableShops } = require('../utils/shopOrderDistanceRank');

const fakeModels = ({ picked, offered, names }) => ({
    customerSelectedService: {
        findAll: async () => picked.map((serviceId) => ({ serviceId })),
    },
    service: {
        findAll: async () => Object.entries(names).map(([id, name]) => ({ id: Number(id), name })),
    },
    agentSelectServices: {
        // offered: { ownerId: [serviceIds] } — only active rows are returned by the real query
        findAll: async ({ where }) => {
            const wanted = new Set(where.serviceId[Object.getOwnPropertySymbols(where.serviceId)[0]]);
            const rows = [];
            for (const [userId, ids] of Object.entries(offered)) {
                ids.filter((id) => wanted.has(id)).forEach((serviceId) => rows.push({ agentServiceId: Number(userId), serviceId }));
            }
            return rows;
        },
    },
});

(async () => {
    const names = { 26: 'Dry Clean', 40: 'Eco Dry Clean', 27: 'Wash & Iron' };

    // Order with Dry Clean + Eco Dry Clean (Dry Clean picked twice: counted once)
    const deps = {
        models: fakeModels({
            picked: [26, 40, 26],
            offered: { 101: [26, 40, 27], 102: [26, 27], 103: [] },
            names,
        }),
    };
    const cov = await coverageForBooking(9001, [101, 102, 103], deps);
    assert.deepStrictEqual(cov.required.map((s) => s.id), [26, 40]);
    assert.deepStrictEqual(cov.missingByOwner.get(101), [], 'offers both: can take it');
    assert.deepStrictEqual(cov.missingByOwner.get(102).map((s) => s.name), ['Eco Dry Clean']);
    assert.deepStrictEqual(cov.missingByOwner.get(103).map((s) => s.name), ['Dry Clean', 'Eco Dry Clean']);

    // An order with no services on record blocks nobody
    const none = await coverageForBooking(9002, [102], {
        models: fakeModels({ picked: [], offered: { 102: [] }, names }),
    });
    assert.deepStrictEqual(none.missingByOwner.get(102), []);

    assert.strictEqual(joinNames([{ name: 'A' }]), 'A');
    assert.strictEqual(joinNames([{ name: 'A' }, { name: 'B' }, { name: 'C' }]), 'A, B and C');

    // Assign list: current shop, then shops that can take the order (nearest first), then the rest
    const sorted = sortAssignableShops([
        { shopName: 'Near but no Eco', distanceKm: 0.5, offersAllServices: false },
        { shopName: 'Far, offers all', distanceKm: 9, offersAllServices: true },
        { shopName: 'Close, offers all', distanceKm: 2, offersAllServices: true },
        { shopName: 'Current', distanceKm: 20, isCurrentShop: true, offersAllServices: true },
    ]).map((s) => s.shopName);
    assert.deepStrictEqual(sorted, ['Current', 'Close, offers all', 'Far, offers all', 'Near but no Eco']);

    console.log('shopServiceCoverage.test.js: ok');
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
