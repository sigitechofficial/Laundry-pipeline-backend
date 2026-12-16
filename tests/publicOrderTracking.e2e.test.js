'use strict';

/**
 * Website "Track your order" over HTTP against the local database and Redis.
 * Run: npm run test:track. Makes its own customers, addresses and orders and removes them.
 */
const assert = require('assert');
const http = require('http');
const express = require('express');
const models = require('../models');
const redis = require('../redis/redis');

const TAG = Date.now();
const PRIVATE = { first: 'Zorvina', last: 'Quillfeather', email: `zorvina-${TAG}@example.test`, phone: '+447400987654', street: '77 Hidden Lane, London, NW3 5QQ', drop: '12 Secret Mews', dropCode: 'SE1 9GF' };
let passed = 0;
const failures = [];
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok   ${name}`);
  } catch (err) {
    failures.push(name);
    console.log(`  FAIL ${name}\n       ${String(err.message).split('\n').slice(0, 6).join('\n       ')}`);
  }
}

async function clearLimits() {
  const keys = await redis.keys('track:*');
  if (keys.length) await redis.del(keys);
}

async function main() {
  if (redis.isOpen === false) await redis.connect();
  await clearLimits();
  const app = express();
  app.set('trust proxy', 1); // as in laundary.js
  app.use(express.json());
  app.use('/track', require('../routes/track'));
  app.use((err, _req, res, _next) => res.status(err.statusCode || err.status || 500).json({ message: err.message }));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  const url = `http://127.0.0.1:${server.address().port}/track`;

  let ipN = 0;
  const freshIp = () => `10.9.${Math.floor(++ipN / 250)}.${(ipN % 250) + 1}`;
  const post = async (body, { ip = freshIp(), raw, type = 'application/json' } = {}) => {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': type, 'x-forwarded-for': ip }, body: raw ?? JSON.stringify(body) });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, text, json, data: json?.data, headers: res.headers };
  };

  const made = { bookings: [], users: [], addresses: [] };
  try {
    const person = async (over) => {
      const u = await models.users.create({ firstName: PRIVATE.first, lastName: PRIVATE.last, email: PRIVATE.email, phoneNum: PRIVATE.phone, status: true, ...over });
      made.users.push(u.id);
      return u;
    };
    const address = async (v) => {
      const a = await models.addressDb.create({ lat: 51.55, lng: -0.17, ...v });
      made.addresses.push(a.id);
      return a;
    };
    const me = await person({});
    const other = await person({ firstName: 'Other', email: `other-${TAG}@example.test`, phoneNum: '+447400111222' });
    const pickup = await address({ userId: me.id, streetAddress: PRIVATE.street });
    const drop = await address({ userId: me.id, streetAddress: PRIVATE.drop, postalcode: PRIVATE.dropCode });
    const sample = await models.booking.findOne({ where: { bookingStatusId: 11 }, order: [['id', 'DESC']], raw: true });
    assert.ok(sample, 'needs one order in the local database');

    const order = async (statusId, over = {}) => {
      const { id: _id, orderTrackId: _t, createdAt: _c, updatedAt: _u, deletedAt: _d, ...base } = sample;
      const b = await models.booking.create({ ...base, bookingStatusId: statusId, customerId: me.id, pickupAddresId: pickup.id, dropOffAddressId: drop.id, pickupCompletedAt: null, deliveryCompletedAt: null, operationalTimeZone: 'Europe/London', ...over }, { hooks: false });
      made.bookings.push(b.id);
      const number = `${b.id}-${String(100000 + (made.bookings.length * 7919) % 900000)}`;
      await b.update({ orderTrackId: number }, { hooks: false });
      await models.bookingHistory.bulkCreate([
        { bookingId: b.id, bookingStatusId: 1, date: '2026-07-01', time: '09:00:00', createdAt: new Date('2026-07-01T08:00:00Z') },
        { bookingId: b.id, bookingStatusId: statusId, date: '2026-07-02', time: '00:30:00', createdAt: new Date('2026-07-01T23:30:00Z') },
      ]);
      return { id: b.id, number };
    };
    const noLeak = (text) => {
      for (const word of [PRIVATE.first, PRIVATE.last, PRIVATE.email, '987654', 'Hidden Lane', 'NW3', 'Secret Mews', 'SE1 9GF', 'driverId', 'customerId', 'laundryShop', 'latitude']) {
        assert.ok(!text.toLowerCase().includes(word.toLowerCase()), `the answer contains "${word}"`);
      }
    };

    console.log('\nEvery status');
    const EXPECT = {
      1: ['Order Created', 0], 2: ['Order Confirmed', 0], 3: ['Awaiting Collection', 1], 4: ['Out for Pickup', 1], 5: ['Driver Reached Pickup', 1],
      6: ['Collecting Items', 1], 7: ['In Transit to Facility', 1], 8: ['Arrived at Facility', 2], 9: ['Items Checked In', 2], 10: ['Invoice Generated', 2],
      11: ['Processing', 2], 12: ['Ready for Delivery', 3], 13: ['Out for Delivery', 3], 14: ['Driver Reached', 3], 15: ['Delivery Failed', 3],
      16: ['Delivered', 4], 17: ['Completed', 4], 18: ['On Hold', 2], 19: ['Cancelled', null], 20: ['Returned to Processing', 2], 21: ['Refunded', null],
      22: ['Issue Resolving', 2], 23: ['Issue Resolved', 2], 24: ['On Hold', 2],
    };
    const known = new Set((await models.bookingStatus.findAll({ raw: true })).map((s) => s.id));
    let processing = null;
    for (const [id, [title, step]] of Object.entries(EXPECT)) {
      if (!known.has(Number(id))) { console.log(`  --   status ${id} is not in this database`); continue; }
      const o = await order(Number(id));
      if (Number(id) === 11) processing = o;
      await check(`${id} ${title}`, async () => {
        const r = await post({ orderNumber: o.number });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.data.status.title, title);
        assert.ok(r.data.status.message);
        if (step === null) assert.strictEqual(r.data.steps, null);
        else {
          const s = r.data.steps.map((x) => x.state);
          assert.strictEqual(s.filter((x) => x === 'current').length, step === 4 ? 0 : 1);
          assert.strictEqual(step === 4 ? s.lastIndexOf('done') : s.indexOf('current'), step);
        }
        assert.strictEqual(r.data.driverOnTheWay, [4, 13].includes(Number(id)));
        assert.strictEqual(r.data.closed, [19, 21].includes(Number(id)));
        assert.strictEqual(r.data.details, null);
        assert.ok(r.data.timeline.length >= 1);
        noLeak(r.text);
      });
    }

    console.log('\nOrder number as typed');
    const n = processing.number;
    for (const [name, v] of [['with #', `#${n}`], ['spaces around', `  ${n}  `], ['spaces around the dash', n.replace('-', ' - ')], ['long dash', n.replace('-', '–')]]) {
      await check(name, async () => assert.strictEqual((await post({ orderNumber: v })).status, 200));
    }
    const wrongSuffix = `${n.slice(0, -1)}${(Number(n.slice(-1)) + 1) % 10}`;
    for (const [name, v, code] of [
      ['only the first part', String(processing.id), 400], ['empty', '', 400], ['missing', undefined, 400], ['null', null, 400], ['letters', 'abc-def', 400],
      ['a number, not text', 12345, 400], ['a list', [n], 200], ['an object', { $ne: null }, 400], ['true', true, 400],
      ['SQL in it', `${n}' OR '1'='1`, 400], ['a wildcard', `${processing.id}-%`, 400], ['script', '<script>alert(1)</script>', 400],
      ['very long', '9'.repeat(5000), 400], ['zero', '0-000000', 404], ['one digit wrong', wrongSuffix, 404], ['negative', `-${n}`, 400], ['Arabic digits', '٢٢٧٧-١٢٣٤٥٦', 400],
    ]) {
      await check(`${name} → ${code}`, async () => {
        const r = await post({ orderNumber: v });
        assert.strictEqual(r.status, code, r.text.slice(0, 200));
        if (code !== 200) noLeak(r.text);
      });
    }
    await check('body is not JSON → 400', async () => assert.strictEqual((await post(null, { raw: '{oops' })).status, 400));
    await check('empty body → 400', async () => assert.strictEqual((await post(null, { raw: '' })).status, 400));
    await check('form body → 400, not a crash', async () => assert.strictEqual((await post(null, { raw: `orderNumber=${n}`, type: 'application/x-www-form-urlencoded' })).status, 400));
    await check('GET is not served', async () => assert.strictEqual((await fetch(`${url}?orderNumber=${n}`)).status, 404));
    await check('answer is never cached', async () => assert.strictEqual((await post({ orderNumber: n })).headers.get('cache-control'), 'no-store'));

    console.log('\nPostcode or email');
    for (const [name, v] of [
      ['collection postcode (inside the street line)', 'NW3 5QQ'], ['lower case, no space', 'nw35qq'], ['delivery postcode (own field)', 'SE1 9GF'],
      ['email', PRIVATE.email], ['email in capitals', PRIVATE.email.toUpperCase()], ['email with spaces around', `  ${PRIVATE.email} `],
    ]) {
      await check(`opens with ${name}`, async () => {
        await clearLimits();
        const r = await post({ orderNumber: n, postcodeOrEmail: v });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.data.details.name, `${PRIVATE.first} ${PRIVATE.last}`);
        assert.ok(r.data.details.collectionAddress.includes('77 Hidden Lane'));
        assert.ok(r.data.details.deliveryAddress.includes('12 Secret Mews'));
        assert.ok(!r.text.includes(PRIVATE.email) && !r.text.includes('7400987654'), 'email and phone stay partly hidden');
        assert.strictEqual(r.data.details.phone, '•••• 7654');
      });
    }
    for (const [name, v] of [
      ['another postcode', 'N1 1AA'], ['half a postcode', 'NW3'], ['only the town', 'London'], ["another customer's email", other.email], ['the street', '77 Hidden Lane'],
      ['@', '@'], ['%', '%'], ['SQL', "' OR 1=1 --"], ['an object', { $ne: '' }], ['a very long text', 'A'.repeat(5000)], ['the phone number', PRIVATE.phone],
    ]) {
      await check(`stays closed with ${name}`, async () => {
        await clearLimits();
        const r = await post({ orderNumber: n, postcodeOrEmail: v });
        assert.strictEqual(r.status, 400, r.text.slice(0, 200));
        noLeak(r.text.replace('77 Hidden Lane', ''));
      });
    }
    await check('only spaces counts as "not given": status without details', async () => {
      const r = await post({ orderNumber: n, postcodeOrEmail: '   ' });
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.data.details, null);
    });
    await check('right email, unknown order → not found', async () => assert.strictEqual((await post({ orderNumber: wrongSuffix, postcodeOrEmail: PRIVATE.email })).status, 404));

    console.log('\nOdd orders');
    await check('no addresses, no customer email', async () => {
      const anon = await person({ firstName: null, lastName: null, email: null, phoneNum: null });
      const o = await order(11, { customerId: anon.id, pickupAddresId: null, dropOffAddressId: null });
      assert.strictEqual((await post({ orderNumber: o.number })).status, 200);
      for (const p of ['null', '@', 'null@null', 'undefined']) assert.strictEqual((await post({ orderNumber: o.number, postcodeOrEmail: p })).status, 400, p);
    });
    await check('no history yet', async () => {
      const o = await order(1);
      await models.bookingHistory.destroy({ where: { bookingId: o.id } });
      const r = await post({ orderNumber: o.number });
      assert.strictEqual(r.status, 200);
      assert.deepStrictEqual(r.data.timeline, []);
    });
    await check('deleted order → not found', async () => {
      const o = await order(11);
      await models.booking.destroy({ where: { id: o.id } });
      assert.strictEqual((await post({ orderNumber: o.number })).status, 404);
    });
    await check('missed collection: says so, without the reason', async () => {
      const o = await order(3, { pickupRescheduleRequired: true, pickupAttemptCount: 1 });
      await models.bookingAttempt.create({ bookingId: o.id, attemptType: 'pickup', attemptNumber: 1, status: 'failed', arrivedAt: new Date('2026-07-02T09:50:00Z'), failedAt: new Date('2026-07-02T10:00:00Z'), failureReason: 'Nobody home, dog in garden', feeAmount: 5, feeCurrency: 'GBP' });
      const r = await post({ orderNumber: o.number });
      assert.strictEqual(r.data.status.title, 'Collection missed');
      assert.strictEqual(r.data.status.attention, true);
      assert.ok(!/dog|Nobody/.test(r.text));
      const full = await post({ orderNumber: o.number, postcodeOrEmail: PRIVATE.email });
      assert.ok(/dog in garden/.test(full.text), 'the customer sees the reason');
    });
    await check('left with the concierge: the public answer does not say where', async () => {
      const o = await order(16);
      await models.bookingAttempt.create({ bookingId: o.id, attemptType: 'delivery', attemptNumber: 1, status: 'unattended', arrivedAt: new Date('2026-07-02T09:50:00Z'), completedAt: new Date('2026-07-02T10:00:00Z'), unattendedMethod: 'concierge', feeCurrency: 'GBP', feeAmount: 0 });
      assert.ok(!/concierge|without the customer/i.test((await post({ orderNumber: o.number })).text));
    });
    await check('summer time: moments are exact and slots are in London time', async () => {
      const o = await order(16, { pickupCompletedAt: new Date('2026-07-01T23:30:00Z') });
      const { data } = await post({ orderNumber: o.number });
      assert.strictEqual(data.timeline[0].at, '2026-07-01T23:30:00.000Z');
      assert.strictEqual(data.collection.done, 'Thu 2 Jul 2026, 00:30');
    });
    await check('timeline is newest first', async () => {
      const { data } = await post({ orderNumber: n });
      const at = data.timeline.map((e) => e.at);
      assert.deepStrictEqual(at, [...at].sort().reverse());
    });
    await check('cancelled order shows no bill', async () => {
      const o = await order(19);
      const { data } = await post({ orderNumber: o.number, postcodeOrEmail: PRIVATE.email });
      assert.strictEqual(data.details.bill, null);
    });
    await check('a part that cannot be read does not break the page', async () => {
      const details = require('../services/support/supportOrderDetails');
      const real = details.billFor;
      details.billFor = async () => { throw new Error('bill is broken (test)'); };
      try {
        const r = await post({ orderNumber: n, postcodeOrEmail: PRIVATE.email });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.data.details.bill, null);
        assert.ok(r.data.details.name);
      } finally { details.billFor = real; }
    });

    console.log('\nGuessing and load');
    await clearLimits();
    await check('15 unknown numbers from one address, then a wait; others are not affected', async () => {
      const ip = freshIp();
      for (let i = 0; i < 15; i += 1) assert.strictEqual((await post({ orderNumber: `1-${200000 + i}` }, { ip })).status, 404);
      assert.strictEqual((await post({ orderNumber: '1-299999' }, { ip })).status, 429);
      assert.strictEqual((await post({ orderNumber: n }, { ip })).status, 429);
      assert.strictEqual((await post({ orderNumber: n })).status, 200);
    });
    await check('guessing the postcode from many addresses is stopped per order', async () => {
      for (let i = 0; i < 8; i += 1) assert.strictEqual((await post({ orderNumber: n, postcodeOrEmail: `N${i} 1AA` })).status, 400);
      assert.strictEqual((await post({ orderNumber: n, postcodeOrEmail: 'NW3 5QQ' })).status, 429);
      assert.strictEqual((await post({ orderNumber: n })).status, 200, 'the status stays open');
    });
    await clearLimits();
    await check('guessing at the same moment is stopped too', async () => {
      const all = await Promise.all(Array.from({ length: 40 }, (_, i) => post({ orderNumber: n, postcodeOrEmail: `E${i % 9} ${i % 9}AB` })));
      const tried = all.filter((r) => r.status === 400).length;
      assert.ok(tried <= 8, `${tried} guesses were checked, 8 allowed`);
    });
    await clearLimits();
    await check('60 requests in 15 minutes from one address, then a wait', async () => {
      const ip = freshIp();
      const codes = [];
      for (let i = 0; i < 61; i += 1) codes.push((await post({ orderNumber: n }, { ip })).status);
      assert.deepStrictEqual([...new Set(codes.slice(0, 60))], [200]);
      assert.strictEqual(codes[60], 429);
    });
    await check('50 customers at once', async () => {
      const t0 = Date.now();
      const all = await Promise.all(Array.from({ length: 50 }, () => post({ orderNumber: n })));
      assert.ok(all.every((r) => r.status === 200));
      console.log(`       (${Date.now() - t0} ms for all)`);
    });
    await check('works when Redis is down', async () => {
      const real = { incr: redis.incr, get: redis.get };
      redis.incr = redis.get = async () => { throw new Error('down'); };
      try {
        assert.strictEqual((await post({ orderNumber: n })).status, 200);
        assert.strictEqual((await post({ orderNumber: n, postcodeOrEmail: 'SE1 9GF' })).status, 200);
      } finally { Object.assign(redis, real); }
    });
  } finally {
    await clearLimits();
    await models.bookingAttempt.destroy({ where: { bookingId: made.bookings }, force: true });
    await models.bookingHistory.destroy({ where: { bookingId: made.bookings }, force: true });
    await models.booking.destroy({ where: { id: made.bookings }, force: true, hooks: false });
    await models.addressDb.destroy({ where: { id: made.addresses }, force: true });
    await models.users.destroy({ where: { id: made.users }, force: true });
    server.close();
  }
  console.log(`\npublicOrderTracking.e2e: ${passed} passed, ${failures.length} failed`);
  failures.forEach((f) => console.log(`  - ${f}`));
  process.exit(failures.length ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
