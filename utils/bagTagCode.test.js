'use strict';
const assert = require('assert');
const { parseBagTagCode: p, bagTagUrl, receiptUrl } = require('./bagTagCode');

const ok = (raw, track, bag) => {
    const r = p(raw);
    assert.ok(r, `should parse: ${raw}`);
    assert.strictEqual(r.orderTrackId, track, raw);
    assert.strictEqual(r.bookingId, Number(track.split('-')[0]), raw);
    assert.strictEqual(r.bag, bag, raw);
};
const no = (raw) => assert.strictEqual(p(raw), null, `should reject: ${String(raw)}`);

// Accepted
ok('https://www.justdrycleans.com/t/2277-123456/2', '2277-123456', 2);
ok('https://www.justdrycleans.com/t/2277-123456', '2277-123456', null);
ok('https://www.justdrycleans.com/t/2277-123456/', '2277-123456', null);
ok('https://www.justdrycleans.com/t/2277-123456/12/', '2277-123456', 12);
ok('HTTPS://WWW.JUSTDRYCLEANS.COM/t/2277-123456/1', '2277-123456', 1);
ok('http://justdrycleans.com/t/2277-123456/3', '2277-123456', 3);
ok('https://www.justdrycleans.com/t/2277-123456/2?utm=x#y', '2277-123456', 2);
ok('justdrycleansagent://t/2277-123456/4', '2277-123456', 4);
ok('justdrycleansagent://t/2277-123456', '2277-123456', null);
ok('  2277-123456 \n', '2277-123456', null);
ok('9-0001', '9-0001', null);
ok('https://www.justdrycleans.com/r/2277-123456', '2277-123456', null);
ok('https://www.justdrycleans.com/r/2277-123456/', '2277-123456', null);

// Rejected
[
    undefined, null, 42, '', '   ', 'hello', '2277', '2277-12', '2277-123456-1', '-123456',
    '0-123456', 'a2277-123456',
    'https://www.justdrycleans.com/invite/JDCKFDCH4',
    'https://www.justdrycleans.com/t/',
    'https://www.justdrycleans.com/t/hello/2',
    'https://www.justdrycleans.com/t/2277-123456/0',
    'https://www.justdrycleans.com/t/2277-123456/abc',
    'https://www.justdrycleans.com/t/2277-123456/1000',
    'https://www.justdrycleans.com/t/2277-123456/2/extra',
    'https://www.justdrycleans.com/x/t/2277-123456',
    'https://justdrycleans.com.evil.com/t/2277-123456/2',
    'https://evil.com/t/2277-123456/2',
    'https://www.justdrycleans.com@evil.com/t/2277-123456',
    'https://user:pw@www.justdrycleans.com/t/2277-123456',
    'https://www.justdrycleans.com:8443/t/2277-123456',
    'ftp://www.justdrycleans.com/t/2277-123456',
    'justdrycleans://invite/JDC7AK7Y8',
    'justdrycleansagent://x/2277-123456',
    'https://www.justdrycleans.com/r/2277-123456/2',
    'https://www.justdrycleans.com/r/',
    'https://www.justdrycleans.com/t/%E0%A4%A/1',
    'https://www.justdrycleans.com/t/' + '1'.repeat(400),
].forEach(no);

assert.strictEqual(bagTagUrl('2277-123456', 2), 'https://www.justdrycleans.com/t/2277-123456/2');
assert.strictEqual(bagTagUrl('2277-123456'), 'https://www.justdrycleans.com/t/2277-123456');
assert.strictEqual(bagTagUrl('nope', 2), null);
assert.deepStrictEqual(p(bagTagUrl('2277-123456', 7)), { orderTrackId: '2277-123456', bookingId: 2277, bag: 7 });

assert.strictEqual(receiptUrl('2277-123456'), 'https://www.justdrycleans.com/r/2277-123456');
assert.strictEqual(receiptUrl('x'), null);

console.log('bagTagCode: all tests passed');
