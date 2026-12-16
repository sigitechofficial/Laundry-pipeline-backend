'use strict';

const assert = require('node:assert/strict');
const { parsePhone, samePhone, phoneFormatError } = require('../services/shared/accountPhone');

const uk = (phoneNum, countryCode = '+44') => ({ phoneNum, countryCode });

for (const typed of ['7911123456', '07911 123456', '+44 7911 123456', '447911123456', '00447911123456', '+44 (0)7911 123456']) {
    assert.ok(samePhone(uk(typed), uk('7911123456')), typed);
    assert.ok(samePhone(uk(typed, null), uk('7911123456')), `${typed}, no country saved`);
}
assert.ok(!samePhone(uk('7911123456', '+92'), uk('7911123456')), 'same digits, another country');
assert.ok(samePhone(uk('03001234567', '+92'), uk('+923001234567', '+92')));
assert.ok(!samePhone(uk(''), uk('')), 'no number is not a shared number');
// A national number that starts with the country's digits is not cut short.
assert.equal(parsePhone('4412345678', '+44').national, '4412345678');

assert.equal(phoneFormatError('07911123456', '+44'), null);
assert.equal(phoneFormatError('501234567', '+971'), null);
assert.match(phoneFormatError(' ', '+44'), /required/);
assert.match(phoneFormatError('12', '+44'), /valid/);
assert.match(phoneFormatError('07911abc456', '+44'), /valid/);

console.log('accountPhone.test.js: all assertions passed');
