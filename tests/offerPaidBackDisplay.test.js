'use strict';

/**
 * A card order paid at booking (e.g. at the minimum): the bill could not take the discount, so
 * it goes back after completion. The Promotions card showed "£0.00 · Not applied" and the
 * referral offer's name ended in "(2)" (live order 2316, 23 Dec 2026). Now the line shows the
 * whole discount as applied, says what goes back, and the referral name has no "(n)".
 *   node tests/offerPaidBackDisplay.test.js
 */

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const { customerPromotionName } = require('../utils/promotionDisplayName');

// Referral offer names: "(n)" keeps each settings version unique in admin, never shown to customers.
assert.equal(customerPromotionName({ name: 'Referral discount: £20 off first order (2)', systemKey: 'referral' }), 'Referral discount: £20 off first order');
assert.equal(customerPromotionName({ name: 'Referral discount: £20 off first order (12) ', systemKey: 'referral' }), 'Referral discount: £20 off first order');
assert.equal(customerPromotionName({ name: 'Referral discount: £20 off first order', systemKey: 'referral' }), 'Referral discount: £20 off first order');
assert.equal(customerPromotionName({ name: 'Summer sale (2)', systemKey: null }), 'Summer sale (2)', 'admin-named offers keep their name');

// The summary: amount = on bill + paid back, applied when anything goes back, not on cash/closed orders.
const src = fs.readFileSync(path.join(__dirname, '../services/promotions/bookingPromotionService.js'), 'utf8');
const body = src.slice(src.indexOf('async function customerPromotionSummary'), src.indexOf('async function customerPromotionSummary') + 9000);
assert.match(body, /normalizePaymentType\(booking\.paymentType\) !== 'cash'/, 'cash orders never pay back');
assert.match(body, /!\[CANCELLED, REFUNDED\]\.includes\(Number\(booking\.bookingStatusId\)\)/, 'cancelled/refunded orders: the cancellation decides');
assert.match(body, /toMinor\(h\.fullDiscountAmount\) - amountMinor/, 'paid back = full discount minus what the bill took');
assert.match(body, /amountMinor > 0 \|\| backMinor > 0/, 'a discount that goes back counts as applied');
assert.match(body, /amount: fromMinor\(amountMinor \+ backMinor\)/, 'the line shows the whole discount');
assert.match(body, /name: shown \? customerPromotionName\(p\)/, 'customers see the name without "(n)"');
assert.match(body, /total: fromMinor\(totalMinor\)/, 'total stays what the bill took (no double counting)');

console.log('offerPaidBackDisplay: all passed');
