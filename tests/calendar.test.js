'use strict';

/**
 * Add to calendar: the .ics format, order times in their own time zone, what
 * customers and shops see, when a change is announced, and feed scopes.
 * No database: models are faked.
 *   node tests/calendar.test.js
 */

const assert = require('assert');
require('./helpers/stubModels')();
const { buildIcs, escapeText, foldLine } = require('../utils/icsCalendar');
const cal = require('../services/calendar/bookingCalendarService');
const changes = require('../services/calendar/calendarChangeService');
const feeds = require('../services/calendar/calendarFeedService');

let failures = 0;
async function test(name, fn) {
    try {
        await fn();
        console.log(`ok  ${name}`);
    } catch (err) {
        failures += 1;
        console.error(`FAIL ${name}\n     ${err.stack || err.message}`);
    }
}

function booking(over = {}) {
    return {
        id: 445,
        orderTrackId: '12-445',
        customerId: 77,
        bookingStatusId: 3,
        collectionDate: new Date('2026-07-14T00:00:00Z'), // summer: London is UTC+1
        collectionTimeFrom: '09:00:00',
        collectionTimeTo: '11:00:00',
        deliveryDate: new Date('2026-12-17T00:00:00Z'), // winter: London is UTC+0
        deliveryTimeFrom: '17:00:00',
        deliveryTimeTo: '19:00:00',
        driverInstructionOptions: 'Collect from the reception',
        driverInstructionOptions1: 'Leave at the door',
        driverInstruction: 'Ring twice',
        driverId: 31,
        deliveryDriverId: 32,
        pickupAddress: { streetAddress: '1 High St', district: 'Camden', postalcode: 'NW1 1AA', apartmentNumber: 4 },
        dropOffAddress: null,
        customer: { firstName: 'Sara', email: 'sara@example.com', phone: '+447700900000' },
        driver: { firstName: 'Ali', lastName: 'Khan' },
        deliveryDriver: null,
        ...over,
    };
}
const TZ = 'Europe/London';

(async () => {
    await test('text escaping and 75-octet folding', () => {
        assert.strictEqual(escapeText('a,b;c\\d\ne'), 'a\\,b\\;c\\\\d\\ne');
        const long = `DESCRIPTION:${'é'.repeat(60)}`;
        const folded = foldLine(long);
        for (const line of folded.split('\r\n')) assert.ok(Buffer.byteLength(line, 'utf8') <= 75, line);
        assert.strictEqual(folded.split('\r\n').map((l, i) => (i ? l.slice(1) : l)).join(''), long);
    });

    await test('window times are wall clock in the order zone (BST and GMT)', () => {
        const ev = cal.bookingEvents(booking(), { tz: TZ });
        const pickup = ev.find((e) => e.leg === 'pickup');
        const delivery = ev.find((e) => e.leg === 'delivery');
        assert.strictEqual(pickup.start.toISOString(), '2026-07-14T08:00:00.000Z');
        assert.strictEqual(pickup.end.toISOString(), '2026-07-14T10:00:00.000Z');
        assert.strictEqual(delivery.start.toISOString(), '2026-12-17T17:00:00.000Z');
        const karachi = cal.bookingEvents(booking(), { tz: 'Asia/Karachi' })[0];
        assert.strictEqual(karachi.start.toISOString(), '2026-07-14T04:00:00.000Z');
    });

    await test('a window ending at midnight ends the next day; string dates work', () => {
        const w = cal.windowInstants('2026-12-02 00:00:00', '22:00', '00:00', TZ);
        assert.strictEqual(w.start.toISOString(), '2026-12-02T22:00:00.000Z');
        assert.strictEqual(w.end.toISOString(), '2026-12-03T00:00:00.000Z');
        assert.strictEqual(cal.windowInstants(null, '09:00', '10:00', TZ), null);
    });

    await test('customer events: brand title, services, shop, stable UIDs, 1 hour alarm', () => {
        const ev = cal.bookingEvents(booking(), { tz: TZ, shopName: 'Clean Co', services: [{ name: 'Dry Cleaning' }] });
        assert.strictEqual(ev.length, 2);
        assert.strictEqual(ev[0].uid, 'order-445-pickup@justdrycleans.com');
        assert.strictEqual(ev[1].uid, 'order-445-delivery@justdrycleans.com');
        assert.ok(ev[0].summary.includes('Order #12-445'));
        assert.ok(ev[0].description.includes('Dry Cleaning'));
        assert.ok(ev[0].description.includes('Clean Co'));
        assert.strictEqual(ev[0].location, 'Flat 4, 1 High St, Camden, NW1 1AA');
        assert.strictEqual(ev[1].location, ev[0].location, 'no drop-off address: delivered to the pickup address');
        assert.strictEqual(ev[0].alarmMinutes, 60);
    });

    await test('shop events: first name, instructions, who is assigned, never phone or email', () => {
        const ev = cal.bookingEvents(booking(), { tz: TZ, audience: 'shop', services: [{ name: 'Wash' }] });
        assert.ok(ev[0].summary.startsWith('Pickup #12-445 · Sara'));
        assert.ok(ev[0].description.includes('Collect from the reception'));
        assert.ok(ev[0].description.includes('Ring twice'));
        assert.ok(ev[0].description.includes('Assigned to: Ali Khan'));
        assert.ok(ev[1].description.includes('Not assigned yet'));
        const all = JSON.stringify(ev);
        assert.ok(!all.includes('+447700900000') && !all.includes('sara@example.com'));
    });

    await test('cancelled orders: events say cancelled, no alarm', () => {
        const ev = cal.bookingEvents(booking({ bookingStatusId: 19 }), { tz: TZ });
        assert.ok(ev.every((e) => e.status === 'CANCELLED' && !e.alarmMinutes));
        assert.strictEqual(cal.fingerprint(booking({ bookingStatusId: 21 })), 'cancelled');
    });

    await test('email .ics: REQUEST with organizer, attendee, UTC times, sequence; CANCEL', () => {
        const loaded = { booking: booking(), tz: TZ, services: [], shopName: null };
        const now = new Date('2026-12-01T12:00:00Z');
        const ics = cal.customerIcs(loaded, { now });
        assert.ok(ics.includes('METHOD:REQUEST'));
        assert.ok(ics.includes('DTSTART:20260714T080000Z'));
        assert.ok(ics.includes('ORGANIZER;CN="Just Dry Cleans":mailto:noreply@justdrycleans.com'));
        assert.ok(/ATTENDEE;CN="Sara";.*:mailto:sara@example\.com/.test(ics.replace(/\r\n /g, '')));
        assert.ok(ics.includes('TRIGGER:-PT60M'));
        assert.ok(ics.endsWith('END:VCALENDAR\r\n'));
        assert.ok(ics.split('\r\n').every((l) => Buffer.byteLength(l) <= 75));
        const later = cal.customerIcs(loaded, { now: new Date(now.getTime() + 1000) });
        const seq = (s) => Number(/SEQUENCE:(\d+)/.exec(s)[1]);
        assert.ok(seq(later) > seq(ics), 'a later .ics has a higher SEQUENCE');
        const cancel = cal.customerIcs(loaded, { method: 'CANCEL', now });
        assert.ok(cancel.includes('METHOD:CANCEL') && cancel.includes('STATUS:CANCELLED') && !cancel.includes('VALARM'));
        const att = cal.icsAttachment(ics, { filename: 'order-12-445.ics' });
        assert.strictEqual(Buffer.from(att.content, 'base64').toString('utf8'), ics);
        assert.strictEqual(att.content_type, 'text/calendar');
    });

    await test('the booked window says whose clock it is (UK time), app gets it too', () => {
        assert.strictEqual(cal.zoneLabel('Europe/London'), 'UK time');
        assert.strictEqual(cal.zoneLabel('America/New_York'), 'New York time');
        const ev = cal.bookingEvents(booking(), { tz: TZ });
        assert.ok(ev[0].description.startsWith('Pickup window 09:00–11:00 UK time'), ev[0].description);
        const shop = cal.bookingEvents(booking(), { tz: TZ, audience: 'shop' });
        assert.ok(shop[0].description.startsWith('Pickup window 09:00–11:00 UK time'));
        const data = cal.customerCalendarJson({ booking: booking(), tz: TZ, services: [] });
        assert.strictEqual(data.zoneLabel, 'UK time');
        assert.strictEqual(data.events[0].zoneWindow, '09:00–11:00');
    });

    await test('app JSON: ISO instants, zone, past flag', () => {
        const data = cal.customerCalendarJson(
            { booking: booking(), tz: TZ, services: [], shopName: null },
            new Date('2026-08-01T00:00:00Z')
        );
        assert.strictEqual(data.timeZone, TZ);
        assert.strictEqual(data.events[0].start, '2026-07-14T08:00:00.000Z');
        assert.strictEqual(data.events[0].past, true);
        assert.strictEqual(data.events[1].past, false);
    });

    await test('change detection: which legs moved, past legs and completed orders are quiet', () => {
        const before = cal.fingerprint(booking());
        const now = new Date('2026-07-01T00:00:00Z');
        assert.strictEqual(changes.decideChange({ stateFp: before, booking: booking(), tz: TZ, now }), null);
        const moved = booking({ collectionTimeFrom: '10:00:00', collectionTimeTo: '12:00:00' });
        assert.deepStrictEqual(changes.decideChange({ stateFp: before, booking: moved, tz: TZ, now }), { kind: 'update', legs: ['pickup'] });
        const both = booking({ collectionDate: '2026-07-15', deliveryDate: '2026-12-18' });
        assert.deepStrictEqual(changes.decideChange({ stateFp: before, booking: both, tz: TZ, now }).legs, ['pickup', 'delivery']);
        // pickup already over: only a delivery change is worth telling
        const late = new Date('2026-08-01T00:00:00Z');
        assert.strictEqual(changes.decideChange({ stateFp: before, booking: moved, tz: TZ, now: late }), null);
        assert.strictEqual(changes.decideChange({ stateFp: before, booking: { ...moved, bookingStatusId: 17 }, tz: TZ, now }), null);
        assert.strictEqual(changes.decideChange({ stateFp: null, booking: moved, tz: TZ, now }), null, 'nothing sent yet: nothing to update');
    });

    await test('cancellation is announced once, and not after the order is over', () => {
        const before = cal.fingerprint(booking());
        const cancelled = booking({ bookingStatusId: 19 });
        const now = new Date('2026-07-01T00:00:00Z');
        assert.deepStrictEqual(changes.decideChange({ stateFp: before, booking: cancelled, tz: TZ, now }), { kind: 'cancel' });
        assert.strictEqual(changes.decideChange({ stateFp: 'cancelled', stateKind: 'cancel', booking: cancelled, tz: TZ, now }), null);
        assert.strictEqual(changes.decideChange({ stateFp: before, booking: cancelled, tz: TZ, now: new Date('2027-01-01T00:00:00Z') }), null);
    });

    await test('push text names the new window in the order zone', () => {
        const moved = booking({ collectionTimeFrom: '10:00:00', collectionTimeTo: '12:00:00' });
        const t = changes.changePushText(moved, ['pickup'], TZ);
        assert.strictEqual(t.title, 'New time for order #12-445');
        assert.ok(t.body.startsWith('Pickup Tue 14 Jul, 10:00–12:00'), t.body);
        assert.ok(t.body.includes('update your calendar'));
    });

    await test('scan: announces a change once (compare-and-set), email + push', async () => {
        const db = require('../models');
        const before = cal.fingerprint(booking());
        const moved = booking({ collectionTimeFrom: '10:00:00', collectionTimeTo: '12:00:00' });
        let state = { bookingId: 445, fingerprint: before, lastKind: 'confirmation' };
        db.booking.findAll = async ({ where }) => (where.id[Object.getOwnPropertySymbols(where.id)[0]] < 445 ? [moved] : []);
        db.bookingCalendarState.findAll = async () => [state];
        db.bookingCalendarState.update = async (vals, { where }) => {
            if (where.fingerprint !== state.fingerprint) return [0];
            state = { ...state, ...vals };
            return [1];
        };
        const emails = [];
        const pushes = [];
        const deps = {
            timeZoneFor: async () => TZ,
            enqueueEmail: async (t, p, o) => emails.push({ t, p, o }),
            sendNotification: async (...a) => pushes.push(a),
        };
        const now = new Date('2026-07-01T00:00:00Z');
        const r1 = await changes.scanChanges({ since: now, now }, deps);
        assert.deepStrictEqual(r1, { checked: 1, updates: 1, cancels: 0 });
        assert.strictEqual(emails[0].t, 'calendarUpdate');
        assert.deepStrictEqual(emails[0].p, { email: 'sara@example.com', bookingId: 445, kind: 'update', legs: ['pickup'] });
        assert.strictEqual(pushes[0][0], 77);
        assert.strictEqual(pushes[0][3].type, 'BOOKING_TIME_CHANGED');
        const r2 = await changes.scanChanges({ since: now, now }, deps);
        assert.strictEqual(r2.updates, 0, 'same change is not sent twice');
        assert.strictEqual(emails.length, 1);
    });

    await test('SEQUENCE always goes up, even for two files in the same second', async () => {
        let row = { lastSequence: null, update: async (v) => Object.assign(row, v) };
        const deps = { models: { bookingCalendarState: { findOne: async () => row } } };
        const now = new Date('2026-12-01T12:00:00Z');
        const s1 = await changes.nextSequence(445, deps, now);
        const s2 = await changes.nextSequence(445, deps, now);
        const s3 = await changes.nextSequence(445, deps, new Date(now.getTime() - 60000));
        assert.ok(s2 > s1 && s3 > s2, `${s1} ${s2} ${s3}`);
        assert.strictEqual(row.lastSequence, s3);
    });

    await test('feed links: https, webcal, Google and Outlook', () => {
        const l = feeds.feedLinks('abcdefghijklmnopqrstuvwxyz012345', 'https://api.example.com');
        assert.strictEqual(l.url, 'https://api.example.com/calendar/feed/abcdefghijklmnopqrstuvwxyz012345.ics');
        assert.strictEqual(l.webcalUrl, 'webcal://api.example.com/calendar/feed/abcdefghijklmnopqrstuvwxyz012345.ics');
        assert.ok(l.googleUrl.startsWith('https://calendar.google.com/calendar/r?cid=webcal%3A%2F%2F'));
        assert.ok(l.outlookUrl.includes(encodeURIComponent(l.url)));
    });

    await test('feed scope: owner and manager see the shop, drivers their own legs', () => {
        assert.strictEqual(feeds.feedScope({ id: 5, classifiedAsId: null }), 'shop');
        assert.strictEqual(feeds.feedScope({ id: 6, classifiedAsId: 1, roleId: 8, employeeOff: 5 }), 'shop');
        assert.strictEqual(feeds.feedScope({ id: 31, classifiedAsId: 1, roleId: 6, employeeOff: 5 }), 'mine');
        const b = booking();
        const mine = feeds.feedEventsFor(b, { scope: 'mine', userId: 31, tz: TZ, services: [] });
        assert.deepStrictEqual(mine.map((e) => e.leg), ['pickup']);
        const shop = feeds.feedEventsFor(b, { scope: 'shop', userId: 5, tz: TZ, services: [] });
        assert.deepStrictEqual(shop.map((e) => e.leg), ['pickup', 'delivery']);
        const where = feeds.feedWhere({ scope: 'mine', userId: 31, shopAddressIds: [16] });
        assert.ok(JSON.stringify(where, (k, v) => v).length > 0);
    });

    await test('feed .ics: unknown token is null; known one lists the shop jobs', async () => {
        const db = require('../models');
        db.calendarFeedToken.findOne = async ({ where }) =>
            where.token === 'tok_aaaaaaaaaaaaaaaaaaaaaa' ? { userId: 5, update: async () => {} } : null;
        db.users.findByPk = async () => ({ id: 5, classifiedAsId: null });
        db.addressDb.findAll = async () => [{ id: 16 }];
        db.booking.findAll = async () => [booking()];
        const deps = {
            timeZoneFor: async () => TZ,
            servicesFor: async () => new Map([[445, [{ name: 'Wash' }]]]),
            shopNames: async () => new Map([[16, 'Clean Co']]),
            now: new Date('2026-07-01T00:00:00Z'),
        };
        assert.strictEqual(await feeds.feedIcs('nope_aaaaaaaaaaaaaaaaaaaa', deps), null);
        const ics = await feeds.feedIcs('tok_aaaaaaaaaaaaaaaaaaaaaa', deps);
        assert.ok(ics.includes('METHOD:PUBLISH'));
        assert.ok(ics.includes('X-WR-CALNAME:Clean Co jobs'));
        assert.strictEqual((ics.match(/BEGIN:VEVENT/g) || []).length, 2);
        assert.ok(!ics.includes('ORGANIZER'), 'feeds are not invitations');
    });

    await test('shop app JSON: uid per leg, ISO times, version changes only when the job changes', async () => {
        const db = require('../models');
        db.users.findByPk = async () => ({ id: 31, classifiedAsId: 1, roleId: 6, employeeOff: 5 });
        db.addressDb.findAll = async () => [{ id: 16 }];
        let b = booking();
        db.booking.findAll = async () => [b];
        const deps = {
            timeZoneFor: async () => TZ,
            servicesFor: async () => new Map([[445, [{ name: 'Wash' }]]]),
            shopNames: async () => new Map([[16, 'Clean Co']]),
            now: new Date('2026-07-01T00:00:00Z'),
        };
        const one = await feeds.feedEventsJson(31, deps);
        assert.strictEqual(one.scope, 'mine');
        assert.strictEqual(one.calendarName, 'My Just Dry Cleans jobs');
        assert.deepStrictEqual(one.events.map((e) => e.leg), ['pickup'], 'driver 31 has only the pickup');
        const e = one.events[0];
        assert.strictEqual(e.uid, 'order-445-pickup@justdrycleans.com');
        assert.strictEqual(e.bookingId, 445);
        assert.strictEqual(e.start, '2026-07-14T08:00:00.000Z');
        assert.ok(/^[0-9a-f]{16}$/.test(e.version));
        const again = await feeds.feedEventsJson(31, deps);
        assert.strictEqual(again.events[0].version, e.version, 'same job, same version');
        b = booking({ collectionTimeFrom: '10:00:00', collectionTimeTo: '12:00:00' });
        const moved = await feeds.feedEventsJson(31, deps);
        assert.notStrictEqual(moved.events[0].version, e.version, 'moved time, new version');
        db.users.findByPk = async () => ({ id: 9, classifiedAsId: 2 });
        assert.strictEqual(await feeds.feedEventsJson(9, deps), null, 'zone admins get no shop jobs');
    });

    await test('a plain .ics without options is valid PUBLISH', () => {
        const ics = buildIcs([], {});
        assert.ok(ics.startsWith('BEGIN:VCALENDAR\r\nVERSION:2.0\r\n'));
        assert.ok(ics.includes('METHOD:PUBLISH'));
    });

    if (failures) {
        console.error(`\n${failures} calendar test(s) failed`);
        process.exit(1);
    }
    console.log('\ncalendar: all passed');
})();
