'use strict';

/** A driver's round: who is next, how many stops come first, and the times told (utils/driverRound.js). */

const assert = require('assert');
const {
  phaseOf, openStops, orderAfterSettingOff, orderAsAsked, describeRound, customerView,
  hidesDriver, windowText, waitingMessage,
} = require('../utils/driverRound');

const MIN = 60 * 1000;
const now = Date.parse('2026-12-16T11:00:00Z');
const at = (hhmm) => new Date(`2026-12-16T${hhmm}:00Z`);
const stop = (bookingId, position, extra = {}) => ({
  bookingId, position, leg: 'pickup', phase: 'planned', slotFrom: at('11:00'), slotTo: at('13:00'),
  point: { lat: 51.5 + bookingId * 0.01, lng: -0.1 }, placed: false,
  driveSeconds: 600, driveFromBookingId: bookingId - 1,
  startedAt: null, arrivedAt: null, windowFrom: null, windowTo: null, ...extra,
});
const going = (bookingId, position, extra = {}) =>
  stop(bookingId, position, { phase: 'on_the_way', startedAt: new Date(now - position * 1000), ...extra });
const states = (entries) => entries.map((e) => `${e.bookingId}:${e.state}:${e.stopsBefore}`).join(' ');

// Statuses
assert.deepStrictEqual(phaseOf(13), { leg: 'delivery', phase: 'on_the_way' });
assert.strictEqual(phaseOf(6), null, 'collected: the stop is done');
assert.strictEqual(phaseOf(19), null);

// Only the customer the driver is going to is live; the fourth sees three stops before them.
const round = [going(1, 0), going(2, 1), stop(3, 2), stop(4, 3)];
let out = describeRound(round, { now, routeEtaSeconds: 600, minutesPerStop: 5 });
assert.strictEqual(states(out), '1:live:0 2:waiting:1 3:waiting:2 4:waiting:3');
assert.strictEqual(out[0].windowFrom, null, 'the live one has an exact ETA instead');
// 11:10 arrive, then 5 min there + 10 min road each time: 11:25, 11:40, 11:55.
assert.strictEqual(out[3].arrivalAt, now + 55 * MIN);
assert.strictEqual(windowText(out[3], 'Europe/London'), '11:30 to 12:20');
assert.strictEqual(windowText(out[3], 'Asia/Karachi'), '16:30 to 17:20', "the order's own clock");
assert.ok(out[3].windowFrom <= out[3].arrivalAt && out[3].arrivalAt <= out[3].windowTo);

// The customer gets counts and times only.
assert.deepStrictEqual(Object.keys(customerView(out[3])).sort(), ['late', 'state', 'stopsBefore', 'window', 'windowFrom', 'windowTo']);
assert.ok(hidesDriver(customerView(out[3])));
assert.ok(!hidesDriver(customerView(out[0])));
assert.ok(!hidesDriver(null), 'outside a round nothing is hidden');

// At the first address: the second still waits; once the driver sets off again it is theirs.
const there = { phase: 'arrived', startedAt: new Date(now - 20 * MIN), arrivedAt: new Date(now - 3 * MIN) };
out = describeRound([stop(1, 0, there), going(2, 1, { startedAt: new Date(now - 10 * MIN) })], { now });
assert.strictEqual(states(out), '1:arrived:0 2:waiting:1');
out = describeRound([stop(1, 0, there), going(2, 1, { startedAt: new Date(now) })], { now });
assert.strictEqual(states(out), '2:live:0', 'set off after arriving: that stop is behind them');
// An order forgotten at "arrived" does not hold everyone up.
assert.strictEqual(openStops([stop(1, 0, { ...there, arrivedAt: new Date(now - 50 * MIN) }), stop(2, 1)], now).length, 1);
// At the next address too, the one before not marked collected: only the last one counts.
assert.deepStrictEqual(
  openStops([
    stop(1, 0, { ...there, arrivedAt: new Date(now - 20 * MIN) }),
    stop(2, 1, { ...there, arrivedAt: new Date(now - 5 * MIN) }),
    stop(3, 2),
  ], now).map((s) => s.bookingId),
  [2, 3]
);

// Nobody set off to yet: first is "next", not live.
out = describeRound([stop(1, 0), stop(2, 1)], { now });
assert.strictEqual(states(out), '1:next:0 2:waiting:1');

// Never before the booked time, and late when it is past it.
out = describeRound([going(1, 0), stop(2, 1, { slotFrom: at('15:00'), slotTo: at('16:00') })], { now, routeEtaSeconds: 600 });
assert.strictEqual(out[1].windowFrom, at('15:00').getTime());
assert.strictEqual(out[1].late, false);
out = describeRound([going(1, 0), stop(2, 1, { slotFrom: at('09:00'), slotTo: at('10:00') })], { now, routeEtaSeconds: 600 });
assert.strictEqual(out[1].late, true);

// A window that still holds is kept; one that does not is replaced.
const told = { windowFrom: at('11:10'), windowTo: at('11:40') };
out = describeRound([going(1, 0), stop(2, 1, told)], { now, routeEtaSeconds: 700 });
assert.strictEqual(out[1].windowFrom, at('11:10').getTime());
out = describeRound([going(1, 0), stop(2, 1, told)], { now, routeEtaSeconds: 3600 });
assert.ok(out[1].windowFrom > at('11:40').getTime());

// No road time yet (or measured from another stop): the straight line gives one.
out = describeRound([going(1, 0), stop(2, 1, { driveFromBookingId: 99, driveSeconds: 1 })], { now, routeEtaSeconds: 600 });
assert.ok(out[1].arrivalAt > now + 16 * MIN && out[1].arrivalAt < now + 25 * MIN);

// Setting off: before everything planned.
assert.deepStrictEqual(orderAfterSettingOff([stop(1, 0), stop(2, 1), going(3, 2)], 3), [3, 1, 2]);
// "On the way" tapped on every order, the last one first booked: booked time decides.
assert.deepStrictEqual(orderAfterSettingOff([
  going(1, 0, { slotFrom: at('12:00') }), going(2, 1, { slotFrom: at('13:00') }), going(4, 2, { slotFrom: at('11:00') }),
], 4), [4, 1, 2]);
// Same time: the order they were tapped in.
assert.deepStrictEqual(orderAfterSettingOff([going(5, 0), going(2, 1)], 2), [5, 2]);
// The driver's own order wins over booked times.
assert.deepStrictEqual(orderAfterSettingOff([
  going(1, 0, { placed: true, slotFrom: at('13:00') }), going(2, 1, { placed: true, slotFrom: at('11:00') }),
], 2), [1, 2]);
// A started trip left out of the list stays.
assert.deepStrictEqual(orderAsAsked([going(1, 0), stop(2, 1), stop(3, 2)], [3]), [3, 1]);

// Words
assert.strictEqual(waitingMessage(customerView(describeRound(round, { now, routeEtaSeconds: 600 })[1], 'Europe/London'), 'pickup').body,
  'We are coming to collect your laundry: 1 stop before you. Expected 11:10 to 11:40.');
assert.strictEqual(waitingMessage({ state: 'waiting', stopsBefore: 3 }, 'delivery').body,
  'Your laundry is on its way: 3 stops before you.');
assert.strictEqual(waitingMessage({ state: 'live', stopsBefore: 0 }, 'pickup'), null);

console.log('driverRound: OK');
