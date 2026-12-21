'use strict';

/** Which status moves PATCH /admin/editOrder allows (services/Admin/adminOrderStatusChange.js). */
const assert = require('assert');
const { assertAdminStatusTransition } = require('../services/Admin/adminOrderStatusChange');

const ok = (from, to, pickedUp = true) => assert.doesNotThrow(() => assertAdminStatusTransition({ from, to, pickedUp }), `${from} → ${to} should be allowed`);
const no = (from, to, pickedUp = true, re = /./) => assert.throws(
  () => assertAdminStatusTransition({ from, to, pickedUp }),
  (err) => err.statusCode === 400 && re.test(err.message),
  `${from} → ${to} should be refused`
);

// Same status (edit form re-sends it) is never a change.
ok(17, 17); ok(19, 19);
// Normal corrections, forwards and backwards, and cancelling an active order.
ok(3, 8); ok(8, 6); ok(11, 9); ok(1, 3, false); ok(3, 19, false); ok(11, 19); ok(18, 11); ok(14, 15);
// Delivered / Completed after pickup; between the two; to an issue status.
ok(14, 17); ok(12, 16); ok(16, 17); ok(17, 16); ok(17, 22); ok(23, 17);
// Refunded may still be recorded as cancelled, or get an issue status.
ok(21, 19); ok(21, 23);

no(3, 17, false, /not been collected/);
no(1, 16, false, /not been collected/);
no(19, 3, true, /cancelled/);
no(19, 17, true, /cancelled/);
no(17, 11, true, /already been delivered/);
no(16, 3, true, /already been delivered/);
no(17, 19, true, /Refund/);
no(11, 21, true, /Refund/);
no(21, 11, true, /refunded/);
no(3, 0, true, /valid/);

// Invoice already finalised by the shop: no going back before the invoice (order 2299).
const fin = (from, to) => () => assertAdminStatusTransition({ from, to, pickedUp: true, invoiceFinalized: true });
assert.throws(fin(11, 8), (err) => err.statusCode === 400 && /finalised the invoice/.test(err.message));
assert.throws(fin(11, 3), /finalised the invoice/);
assert.throws(fin(12, 7), /finalised the invoice/);
assert.doesNotThrow(fin(11, 9));
assert.doesNotThrow(fin(11, 19));
assert.doesNotThrow(fin(11, 12));
assert.doesNotThrow(fin(14, 17));
assert.doesNotThrow(fin(8, 8));
// A draft invoice is still open work at status 8.
ok(11, 8);

console.log('adminOrderStatusTransition.test.js: all passed');
process.exit(0);
