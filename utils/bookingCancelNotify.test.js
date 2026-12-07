'use strict';

const assert = require('assert/strict');
const {
    CANCELLED_BY_CUSTOMER_EVENT,
    cancelNotifyShopAddressId,
    cancelNotifyRecipients,
    notifyShopOfCustomerCancellation,
    notifyShopOfAdminCancellation,
    adminCancelCustomerMessage,
} = require('./bookingCancelNotify');

function recorder({ owners = { 1: 2 }, failSocket = false, failPush = false } = {}) {
    const events = [];
    const pushes = [];
    return {
        events,
        pushes,
        deps: {
            findShopOwnerUserId: async (addressId) => owners[addressId] ?? null,
            sendEvent: async (userId, event) => {
                if (failSocket) throw new Error('socket down');
                events.push({ userId, event });
            },
            sendNotification: async (userId, title, body, data) => {
                if (failPush) throw new Error('fcm down');
                pushes.push({ userId, title, body, data });
            },
        },
    };
}

async function main() {
    // Real booking row loaded by cancelCustomerBooking for booking 185 (cash, accepted by
    // shop address 1 whose owner is user 2, kept with the owner as driver), captured
    // after a customer cancellation on the local stack.
    const booking185 = {
        id: 185,
        orderTrackId: '185-911203',
        laundryShopId: 1,
        adminAssignedShopId: null,
        driverId: 2,
    };

    // Owner who is also the driver is told once, over socket and push.
    {
        const r = recorder();
        assert.deepEqual(await notifyShopOfCustomerCancellation(booking185, r.deps), [2]);
        const body = 'Order #185-911203 was cancelled by the customer. Do not collect it.';
        assert.deepEqual(r.events, [
            { userId: 2, event: { type: CANCELLED_BY_CUSTOMER_EVENT, data: { bookingId: 185, message: body } } },
        ]);
        assert.deepEqual(r.pushes, [
            {
                userId: 2,
                title: 'Order cancelled',
                body,
                data: { bookingId: '185', orderTrackId: '185-911203', type: 'bookingCancelledByCustomer', message: body },
            },
        ]);
        // FCM data values must all be strings.
        for (const v of Object.values(r.pushes[0].data)) assert.equal(typeof v, 'string');
    }

    // A separate driver is told as well as the owner.
    {
        const r = recorder();
        const told = await notifyShopOfCustomerCancellation({ ...booking185, driverId: 9 }, r.deps);
        assert.deepEqual(told, [2, 9]);
        assert.equal(r.pushes.length, 2);
    }

    // Waiting for the admin-targeted shop to accept: that shop's owner is told.
    {
        const r = recorder({ owners: { 7: 70 } });
        const told = await notifyShopOfCustomerCancellation(
            { id: 186, orderTrackId: '186-1', laundryShopId: null, adminAssignedShopId: 7, driverId: null },
            r.deps
        );
        assert.deepEqual(told, [70]);
    }

    // Still an open offer (no shop, no driver): nobody to tell, nothing sent.
    {
        const r = recorder();
        const told = await notifyShopOfCustomerCancellation(
            { id: 182, orderTrackId: '182-895281', laundryShopId: null, adminAssignedShopId: null, driverId: null },
            r.deps
        );
        assert.deepEqual(told, []);
        assert.equal(r.events.length + r.pushes.length, 0);
    }

    // Socket or push failures never reach the cancel flow; the other channel still goes.
    {
        const r = recorder({ failSocket: true });
        assert.deepEqual(await notifyShopOfCustomerCancellation(booking185, r.deps), [2]);
        assert.equal(r.pushes.length, 1);
        const r2 = recorder({ failPush: true });
        assert.deepEqual(await notifyShopOfCustomerCancellation(booking185, r2.deps), [2]);
        assert.equal(r2.events.length, 1);
        const broken = { ...recorder().deps, findShopOwnerUserId: async () => { throw new Error('db'); } };
        assert.deepEqual(await notifyShopOfCustomerCancellation(booking185, broken), []);
    }

    // Admin (support) cancellation: owner, collection and delivery driver, admin wording,
    // same event type the shop app already drops orders on.
    {
        const r = recorder();
        const told = await notifyShopOfAdminCancellation({ ...booking185, driverId: 9, deliveryDriverId: 11 }, r.deps);
        assert.deepEqual(told, [2, 9, 11]);
        const body = 'Order #185-911203 was cancelled by Just Dry Cleans support. Do not collect it.';
        assert.deepEqual(r.events[0], {
            userId: 2,
            event: { type: CANCELLED_BY_CUSTOMER_EVENT, data: { bookingId: 185, message: body, cancelledBy: 'admin' } },
        });
        assert.equal(r.pushes[0].body, body);
        assert.equal(r.pushes[0].data.cancelledBy, 'admin');
        for (const p of r.pushes) for (const v of Object.values(p.data)) assert.equal(typeof v, 'string');
        assert.ok(!/by the customer/.test(body));
    }
    // Laundry already at the shop: no "do not collect".
    {
        const r = recorder();
        await notifyShopOfAdminCancellation(booking185, r.deps, { collected: true });
        assert.equal(r.pushes[0].body, 'Order #185-911203 was cancelled by Just Dry Cleans support.');
    }
    // The customer flow never tells the delivery driver (unchanged).
    {
        const r = recorder();
        assert.deepEqual(await notifyShopOfCustomerCancellation({ ...booking185, deliveryDriverId: 11 }, r.deps), [2]);
    }
    // Customer words: support cancelled it, money outcome, never "you cancelled".
    {
        const m = adminCancelCustomerMessage({ id: 185, orderTrackId: '185-911203' }, { refundAmount: 12.5, currencySymbol: '£' });
        assert.equal(m.body, 'Your order #185-911203 was cancelled by Just Dry Cleans support. £12.50 is being refunded to your card; it can take a few working days to appear. No cancellation fee applies.');
        const h = adminCancelCustomerMessage({ id: 9 }, { holdReleased: true });
        assert.match(h.body, /^Your order #9 was cancelled by Just Dry Cleans support\. The hold on your card has been released\./);
        assert.ok(!/you cancelled/i.test(h.body));
    }

    assert.equal(cancelNotifyShopAddressId({ laundryShopId: 3, adminAssignedShopId: 4 }), 3);
    assert.deepEqual(cancelNotifyRecipients({ shopOwnerUserId: '2', driverId: 0 }), [2]);

    console.log('bookingCancelNotify.test.js: all assertions passed');
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
