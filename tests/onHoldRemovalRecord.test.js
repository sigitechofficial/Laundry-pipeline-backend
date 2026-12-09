'use strict';

/**
 * What an on-hold "don't clean" took off the bill (utils/onHoldRemovalRecord.js), with the
 * real add-on rules of services/Agent/onHoldLineTargetService.js, and the office's
 * on-hold records check (services/Agent/onHoldCreateService.js).
 */

const assert = require('assert/strict');
const lineTargets = require('../services/Agent/onHoldLineTargetService');
const {
    buildRemovalRecord,
    legacyRemovalRecord,
    removalColumns,
    readRemovalRecord,
} = require('../utils/onHoldRemovalRecord');
const { cleanHoldRecords, ADMIN_STATUSES, SHOP_STATUSES } = require('../services/Agent/onHoldCreateService');

function line({ items, unitPrice, addOns = [] }) {
    return lineTargets.finishOption({
        serviceId: 1,
        subCategoryId: 2,
        itemName: 'Wool Trousers',
        unitPrice,
        targetServiceRowId: 10,
        targetLineNum: null,
        items,
        addOns,
        repairItems: [],
    });
}

// 3 trousers at £9, Stain Removal £4 on every piece: one piece back = £9 + £4.
{
    const opt = line({ items: 3, unitPrice: 9, addOns: [{ addOnServiceId: 5, name: 'Stain Removal', items: 3, price: 4, pieces: null }] });
    const rec = buildRemovalRecord(opt, 1, null, [], lineTargets);
    assert.equal(rec.pieces, 1);
    assert.equal(rec.itemAmount, 9);
    assert.deepEqual(rec.addOns, [{ name: 'Stain Removal', price: 4, units: 1, amount: 4 }]);
    assert.equal(rec.amount, 13);
    assert.equal(rec.amount, lineTargets.amountOffFor(opt, 1, null, []), 'same as the amount shown before');
}

// 1 trouser with 3× Stain Removal: the whole line goes, every unit with it.
{
    const opt = line({ items: 1, unitPrice: 9, addOns: [{ addOnServiceId: 5, name: 'Stain Removal', items: 3, price: 6, pieces: null }] });
    const rec = buildRemovalRecord(opt, 1, null, [], lineTargets);
    assert.equal(rec.addOns[0].units, 3);
    assert.equal(rec.amount, 27);
}

// Add-on on only some pieces, not known which: comes off only when ticked.
{
    const opt = line({ items: 2, unitPrice: 10, addOns: [{ addOnServiceId: 7, name: 'Re-Proof', items: 1, price: 5, pieces: null }] });
    assert.equal(buildRemovalRecord(opt, 1, null, [], lineTargets).amount, 10);
    assert.equal(buildRemovalRecord(opt, 1, null, [7], lineTargets).amount, 15);
}

// Known piece: only that piece's add-ons.
{
    const opt = line({
        items: 2,
        unitPrice: 10,
        addOns: [
            { addOnServiceId: 7, name: 'Re-Proof', items: 1, price: 5, pieces: [2] },
            { addOnServiceId: 8, name: 'Crease', items: 1, price: 3, pieces: [1] },
        ],
    });
    const rec = buildRemovalRecord(opt, 1, 2, [], lineTargets);
    assert.equal(rec.pieceNo, 2);
    assert.equal(rec.pieceCount, 2);
    assert.deepEqual(rec.addOns.map((a) => a.name), ['Re-Proof']);
    assert.equal(rec.amount, 15);
}

// Saved and read back (MariaDB gives DECIMAL as text).
{
    const opt = line({ items: 2, unitPrice: 9.5 });
    const cols = removalColumns(buildRemovalRecord(opt, 2, null, [], lineTargets));
    assert.equal(cols.removedPieces, 2);
    assert.equal(cols.removedAmount, 19);
    const back = readRemovalRecord({ ...cols, removedAmount: '19.00' });
    assert.equal(back.amount, 19);
    assert.equal(back.unitPrice, 9.5);
    assert.equal(back.pieces, 2);
    assert.equal(readRemovalRecord({ removedDetail: null, removedAmount: null }), null);
    assert.equal(readRemovalRecord({ removedDetail: 'not json', removedAmount: '4.00', removedPieces: 1 }).amount, 4);
}

// Older app hold (no line): plain price.
{
    const rec = legacyRemovalRecord({ itemName: 'Shirt', unitPrice: 3, pieces: 2 });
    assert.equal(rec.amount, 6);
    assert.equal(rec.source, 'legacy');
}

// Records check: the office uses the same rules as the shop.
{
    const ok = cleanHoldRecords(
        [
            { bookingId: 5, serviceId: 1, subCategoryId: 2, noOfItems: 1, description: '  Risk: colour run  ' },
            { bookingId: 5, serviceId: 1, subCategoryId: 2, noOfItems: 1, targetServiceRowId: 10, targetPieceNo: 2 },
        ],
        (a, b) => `${a}:${b}`
    );
    assert.equal(ok.bookingId, 5);
    assert.equal(ok.requestedByKey.get('1:2'), 2);
    assert.equal(ok.cleanRecords[0].description, 'Risk: colour run');
    assert.equal(ok.cleanRecords[1].choice.targetServiceRowId, 10);
    assert.equal(ok.cleanRecords[1].targetPieceNo, 2);
    const bad = (records, re) => assert.throws(() => cleanHoldRecords(records, (a, b) => `${a}:${b}`), re);
    bad([], /at least one/);
    bad([{ bookingId: 5, serviceId: 1, subCategoryId: 2, noOfItems: 0 }], /how many pieces/);
    bad([{ bookingId: 5, serviceId: 0, subCategoryId: 2, noOfItems: 1 }], /service and item/);
    bad([{ bookingId: 5, serviceId: 1, subCategoryId: 2, noOfItems: 1 }, { bookingId: 6, serviceId: 1, subCategoryId: 2, noOfItems: 1 }], /same order/);
    assert.deepEqual(SHOP_STATUSES, [9, 10, 11]);
    assert.deepEqual(ADMIN_STATUSES, [9, 10, 11, 18, 22]);
}

console.log('onHoldRemovalRecord tests passed');
