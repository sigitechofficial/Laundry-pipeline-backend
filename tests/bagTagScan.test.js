'use strict';

/** Bag tag scan: parse → shop check → staff access → action.  node tests/bagTagScan.test.js */

const assert = require('assert');
const { scanBagTag, scanAction, staffAccessError, NOT_A_TAG, NOT_FOUND } = require('../services/Agent/bagTagScanService');

const SHOP_OWNER = 50;
const OTHER_SHOP_OWNER = 60;
const URL2 = 'https://www.justdrycleans.com/t/2277-123456/2';

function deps({ row, owner = SHOP_OWNER, canMark = true } = {}) {
    const calls = { load: [], mark: 0 };
    return {
        calls,
        overrides: {
            async loadBooking(id, track) {
                calls.load.push([id, track]);
                if (row === null) return null;
                const r = row || {};
                if (id !== 2277 || track !== '2277-123456') return null;
                return {
                    id: 2277,
                    orderTrackId: '2277-123456',
                    bookingStatusId: 8,
                    laundryShopId: 9,
                    driverId: 70,
                    deliveryDriverId: null,
                    totalBags: 3,
                    customer: { firstName: 'Amina' },
                    ...r,
                };
            },
            async resolveShopOwnerUserId(shopId) {
                return shopId === 9 ? owner : null;
            },
            async canMarkReceived() {
                calls.mark += 1;
                return canMark;
            },
        },
    };
}

const owner = { req: {}, shopAgentId: SHOP_OWNER, actorId: SHOP_OWNER, canViewBoard: true };

async function rejects(promise, status, message) {
    await assert.rejects(promise, (err) => {
        assert.strictEqual(err.statusCode, status, err.message);
        if (message) assert.strictEqual(err.message, message);
        return true;
    });
}

(async () => {
    // --- pure rules ---------------------------------------------------------
    assert.strictEqual(scanAction(7).action, 'markReceived');
    assert.strictEqual(scanAction(8).action, 'addServices');
    assert.strictEqual(scanAction(9).action, 'addServices');
    for (const s of [1, 2, 3, 4, 5, 6]) assert.strictEqual(scanAction(s).action, 'notCollected', `status ${s}`);
    for (const s of [10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 0, 99]) {
        assert.strictEqual(scanAction(s).action, 'openOrder', `status ${s}`);
        assert.ok(scanAction(s).message);
    }
    assert.match(scanAction(19).message, /cancelled/);

    assert.strictEqual(staffAccessError({ canViewBoard: true, actorId: 1, statusId: 8 }), null);
    assert.strictEqual(staffAccessError({ canViewBoard: false, actorId: 70, driverId: 70, statusId: 8 }), null);
    assert.strictEqual(staffAccessError({ canViewBoard: false, actorId: 71, driverId: 70, statusId: 8 }), "This order isn't assigned to you");
    assert.match(staffAccessError({ canViewBoard: false, actorId: 71, driverId: 70, deliveryDriverId: 71, statusId: 11 }), /Delivery starts/);
    assert.strictEqual(staffAccessError({ canViewBoard: false, actorId: 71, driverId: 70, deliveryDriverId: 71, statusId: 12 }), null);

    // --- owner scans a bag at the shop (8): add services ---------------------
    {
        const d = deps();
        const r = await scanBagTag({ ...owner, code: URL2 }, d.overrides);
        assert.deepStrictEqual(
            { ...r, message: undefined },
            {
                bookingId: 2277,
                orderTrackId: '2277-123456',
                bag: 2,
                totalBags: 3,
                bagOutOfRange: false,
                status: 8,
                statusName: 'Delivered Laundry to Shop',
                action: 'addServices',
                canMarkReceived: false,
                customerFirstName: 'Amina',
                message: undefined,
            }
        );
        assert.strictEqual(d.calls.mark, 0, 'no mark-received check outside status 7');
    }

    // --- every accepted form reaches the same order --------------------------
    for (const code of ['2277-123456', ' justdrycleansagent://t/2277-123456/1 ', 'http://justdrycleans.com/t/2277-123456']) {
        const r = await scanBagTag({ ...owner, code }, deps().overrides);
        assert.strictEqual(r.bookingId, 2277, code);
    }

    // --- in transit (7): mark received, with and without the right ---------
    {
        const d = deps({ row: { bookingStatusId: 7 } });
        const r = await scanBagTag({ ...owner, code: URL2 }, d.overrides);
        assert.strictEqual(r.action, 'markReceived');
        assert.strictEqual(r.canMarkReceived, true);
        assert.strictEqual(d.calls.mark, 1);
        const d2 = deps({ row: { bookingStatusId: 7 }, canMark: false });
        assert.strictEqual((await scanBagTag({ ...owner, code: URL2 }, d2.overrides)).canMarkReceived, false);
    }

    // --- bag number above the bag count is flagged --------------------------
    {
        const r = await scanBagTag({ ...owner, code: 'https://www.justdrycleans.com/t/2277-123456/5' }, deps().overrides);
        assert.strictEqual(r.bagOutOfRange, true);
    }

    // --- not a tag: 400, no database call ------------------------------------
    for (const code of [undefined, '', 'hello', 'https://evil.com/t/2277-123456/2', 'https://www.justdrycleans.com/invite/JDCKFDCH4']) {
        const d = deps();
        await rejects(scanBagTag({ ...owner, code }, d.overrides), 400, NOT_A_TAG);
        assert.strictEqual(d.calls.load.length, 0);
    }

    // --- unknown order, track not matching the id, other shop: same 404 -----
    await rejects(scanBagTag({ ...owner, code: URL2 }, deps({ row: null }).overrides), 404, NOT_FOUND);
    await rejects(scanBagTag({ ...owner, code: '2278-123456' }, deps().overrides), 404, NOT_FOUND);
    await rejects(scanBagTag({ ...owner, code: URL2 }, deps({ owner: OTHER_SHOP_OWNER }).overrides), 404, NOT_FOUND);
    await rejects(scanBagTag({ ...owner, code: URL2 }, deps({ row: { laundryShopId: null } }).overrides), 404, NOT_FOUND);
    await rejects(scanBagTag({ ...owner, shopAgentId: undefined, code: URL2 }, deps().overrides), 404, NOT_FOUND);

    // --- staff without board rights ------------------------------------------
    const driver = { req: {}, shopAgentId: SHOP_OWNER, actorId: 70, canViewBoard: false };
    const otherDriver = { ...driver, actorId: 71 };
    assert.strictEqual((await scanBagTag({ ...driver, code: URL2 }, deps().overrides)).action, 'addServices');
    await rejects(scanBagTag({ ...otherDriver, code: URL2 }, deps().overrides), 403, "This order isn't assigned to you");
    // Other-shop check happens before the assignment check (no leak through 403).
    await rejects(scanBagTag({ ...otherDriver, code: URL2 }, deps({ owner: OTHER_SHOP_OWNER }).overrides), 404, NOT_FOUND);

    // --- cancelled order: open normally with a message -----------------------
    {
        const r = await scanBagTag({ ...owner, code: URL2 }, deps({ row: { bookingStatusId: 19 } }).overrides);
        assert.strictEqual(r.action, 'openOrder');
        assert.strictEqual(r.statusName, 'Cancelled');
    }

    console.log('bagTagScan: all tests passed');
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
