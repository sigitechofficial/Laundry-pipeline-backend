'use strict';

/**
 * Staff support tickets: who may report what, who sees which ticket, whose phone the answer
 * goes to (no database; tests/supportStaffTickets.e2e.test.js runs the same against one).
 */
const assert = require('assert');
require('./stubSequelizeModels').install();
process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || 'test-secret';

const catalog = require('../services/support/supportCatalog');
const service = require('../services/support/supportTicketService');
const { requireShopStaff } = require('../middlewares/requireShopOwner');

const may = catalog.staffRoleMayReport;
const staff = catalog.SEED_CATEGORIES.filter((c) => c.audience === 'shop');
const byCode = Object.fromEntries(staff.map((c) => [c.code, c]));

// Every staff type: a known group, a label that fits, and a code that fits its column.
for (const c of staff) {
  assert.ok(c.groupCode.startsWith('shop'), c.code);
  assert.ok(catalog.GROUP_LABELS[c.groupCode], c.code);
  assert.ok(c.groupCode.length <= 20 && c.code.length <= 40 && (c.hint || '').length <= 255, c.code);
  assert.ok(!(c.needsOrder && catalog.isOrderOptional(c)), `${c.code}: needed or optional, not both`);
}
// Lists in the code name real types.
for (const code of [...catalog.PRIVATE_STAFF_CODES, 'shop_payout', 'shop_invoice_wrong', 'shop_details_change', 'shop_team_access']) assert.ok(byCode[code], code);

// Emergencies never wait for an order or a photo.
for (const code of ['shop_accident', 'shop_injury', 'shop_theft']) {
  assert.strictEqual(byCode[code].priority, 'urgent');
  assert.strictEqual(byCode[code].needsOrder, false);
  assert.strictEqual(byCode[code].minPhotos, 0);
  assert.ok(catalog.isOrderOptional(byCode[code]));
}

// Safety reports: real types, all urgent, never waiting for an order or a photo.
for (const code of catalog.SAFETY_CODES) {
  assert.ok(byCode[code], code);
  assert.strictEqual(byCode[code].priority, 'urgent', code);
  assert.strictEqual(byCode[code].groupCode, 'shop_safety', code);
  assert.strictEqual(byCode[code].minPhotos, 0, code);
}
assert.deepStrictEqual(staff.filter((c) => c.groupCode === 'shop_safety').map((c) => c.code).sort(), [...catalog.SAFETY_CODES].sort());
assert.ok(service.QUEUES.includes('safety'));

// The types added for the help hub: on a job they need the order; a fine needs its photo.
for (const code of ['shop_extra_items', 'shop_change_address', 'shop_step_blocked']) assert.strictEqual(byCode[code].needsOrder, true, code);
assert.strictEqual(byCode.shop_change_address.priority, 'high');
assert.strictEqual(byCode.shop_parking_fine.minPhotos, 1);
assert.ok(catalog.isOrderOptional(byCode.shop_parking_fine) && catalog.isOrderOptional(byCode.shop_supplies) === false);
assert.ok(may('shop_parking_fine', 'driver') && may('shop_supplies', 'driver'));

// Who may report what
assert.ok(may('shop_accident', 'driver') && may('shop_accident', 'owner'));
assert.ok(!may('shop_payout', 'driver') && may('shop_payout', 'manager') && may('shop_payout', 'owner'));
assert.ok(may('shop_staff_problem', 'driver') && may('shop_staff_problem', 'manager') && !may('shop_staff_problem', 'owner'));

// A driver's own orders: assigned now, or the leg they finished
const on = service.driverOnOrder;
assert.ok(on({ driverId: 7 }, 7) && on({ deliveryDriverId: '7' }, 7));
assert.ok(on({ driverId: 3, pickupCompletedByUserId: 7 }, 7) && on({ deliveryCompletedByUserId: 7 }, 7));
assert.ok(!on({ driverId: 3, deliveryDriverId: null }, 7));

// Names support reads
const driver = { id: 7, role: 'driver', shopUserId: 3, firstName: 'Omar', lastName: 'Ali' };
const owner = { id: 3, role: 'owner', shopUserId: 3, firstName: 'Sara' };
assert.strictEqual(service.staffSenderName(driver, 'Nov Shop'), 'Omar Ali (driver, Nov Shop)');
assert.strictEqual(service.staffSenderName({ ...driver, firstName: null, lastName: null }, null), 'Driver (shop staff)');
assert.strictEqual(service.staffSenderName(owner, 'Nov Shop'), 'Nov Shop');

// Unread and the push follow the writer; a question to the shop stays with the owner's account
const own = { raisedBy: 'shop', raisedByUserId: 7, shopUserId: 3, shopUnread: 2 };
assert.strictEqual(service.staffUnread(own, driver), 2);
assert.strictEqual(service.staffUnread(own, owner), 0);
assert.strictEqual(service.shopRecipientId(own), 7);
const asked = { raisedBy: 'customer', raisedByUserId: null, shopUserId: 3, shopUnread: 1 };
assert.strictEqual(service.staffUnread(asked, owner), 1);
assert.strictEqual(service.shopRecipientId(asked), 3);
assert.strictEqual(service.shopRecipientId({ raisedBy: 'shop', raisedByUserId: null, shopUserId: 3 }), 3);

// A driver's list is limited to what they wrote
assert.deepStrictEqual(service.shopWhere(driver), { shopUserId: 3, raisedBy: 'shop', raisedByUserId: 7 });

// The door: owner, manager, driver in; admin staff out
const through = (user) => {
  const req = { user };
  let err = null;
  requireShopStaff(req, {}, (e) => { err = e || null; });
  return err ? 'refused' : req.shopStaffRole;
};
assert.strictEqual(through({ id: 3 }), 'owner');
assert.strictEqual(through({ id: 8, classifiedAsId: 1, roleId: 8, employeeOff: 3 }), 'manager');
assert.strictEqual(through({ id: 7, classifiedAsId: 1, roleId: 6, employeeOff: 3 }), 'driver');
assert.strictEqual(through({ id: 9, classifiedAsId: 1, roleId: 99, employeeOff: 3 }), 'driver');
assert.strictEqual(through({ id: 33, classifiedAsId: 2, roleId: 7 }), 'refused');

console.log('supportStaffTickets: all checks passed');
