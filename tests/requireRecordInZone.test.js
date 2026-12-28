'use strict';

require('./stubSequelizeModels').install();

const assert = require('assert');
const guard = require('../middlewares/requireRecordInZone');

const { recordsOf } = guard;

async function run(req, checks) {
  const out = { next: false, status: null, body: null };
  const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return b; } };
  const seen = [];
  const all = new Proxy({}, { get: (_t, kind) => async (id, zoneId) => { seen.push([kind, id, zoneId]); return checks ? checks(kind, id) : false; } });
  await guard.create(all)({ method: 'GET', body: {}, ...req }, res, () => { out.next = true; });
  return { ...out, seen };
}

(async () => {
  // What the id in each kind of path is.
  const kinds = [
    ['/getOrderForEdit/12', 'order'], ['/orders/12/recurringPlan', 'order'], ['/bookings/12/refund', 'order'],
    ['/orderPromotions/12/checkCode', 'order'], ['/shopReviews/by-booking/12', 'order'], ['/onHoldLine/12', 'hold'], ['/outstandingFees/12/events', 'fee'],
    ['/customers/12/shop-assignment', 'customer'], ['/customerCredit/12/adjust', 'customer'], ['/outstandingFees/customer/12', 'customer'],
    ['/singleShopData/12/revenue', 'shop'], ['/shops/business/12/on-hold-reminder', 'shop'], ['/shops/12/payout', 'shop'],
    ['/agents/12/approval', 'shopOwner'], ['/shopAssignmentPolicy/12', 'shopOwner'],
    ['/specificdriverDetail/12', 'shopStaff'], ['/shopEmployees/12/overview', 'shopStaff'], ['/driverHours/12', 'driver'], ['/driverHours/12/trips/5', 'driver'],
    ['/getAdminEmployeeDetail/12', 'adminStaff'], ['/zones/12/catalog/overrides', 'zone'],
  ];
  for (const [path, kind] of kinds) assert.deepStrictEqual(recordsOf(path, {}), [{ kind, id: 12 }], path);
  assert.deepStrictEqual(recordsOf('/allOrderDetails', {}), []);
  assert.deepStrictEqual(recordsOf('/agents/cash-due', {}), []);
  assert.deepStrictEqual(recordsOf('/promotions/12', {}), [], 'promotions check their own zone');
  assert.deepStrictEqual(recordsOf('/updateInvoice', { bookingId: '7' }), [{ kind: 'order', id: 7 }]);
  assert.deepStrictEqual(recordsOf('/updateEmployee', { employeeId: 7 }), [{ kind: 'adminStaff', id: 7 }]);

  // Not limited to a zone: nothing is looked up.
  const free = await run({ path: '/getOrderForEdit/12' });
  assert.strictEqual(free.next, true);
  assert.deepStrictEqual(free.seen, []);

  const closed = await run({ path: '/getOrderForEdit/12', scopedZoneId: 3 });
  assert.strictEqual(closed.next, false);
  assert.strictEqual(closed.status, 404);
  assert.match(closed.body.message, /not found in your zone/);
  assert.deepStrictEqual(closed.seen, [['order', 12, 3]]);
  assert.strictEqual((await run({ path: '/getOrderForEdit/12', scopedZoneId: 3 }, () => true)).next, true);

  // A failed lookup never opens the record.
  const broken = await run({ path: '/getOrderForEdit/12', scopedZoneId: 3 }, () => { throw new Error('db'); });
  assert.strictEqual(broken.next, false);
  assert.strictEqual(broken.status, 403);

  // Roles are shared by every zone.
  assert.strictEqual((await run({ method: 'PUT', path: '/updateRoles', scopedZoneId: 3 })).status, 403);
  assert.strictEqual((await run({ path: '/getAllRoles', scopedZoneId: 3 })).next, true);
  assert.strictEqual((await run({ method: 'PUT', path: '/updateRoles' })).next, true);

  // Nor is the list of zones one zone's to change.
  assert.strictEqual((await run({ method: 'POST', path: '/addZoneByPostcodes', scopedZoneId: 3 })).status, 403);
  assert.strictEqual((await run({ method: 'DELETE', path: '/delete-zone', scopedZoneId: 3 })).status, 403);
  assert.strictEqual((await run({ method: 'POST', path: '/addZoneByPostcodes' })).next, true);

  console.log('requireRecordInZone.test.js: all assertions passed');
  process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
