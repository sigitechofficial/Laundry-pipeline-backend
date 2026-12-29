'use strict';
const assert = require('assert');
const { noShowWait } = require('../utils/noShowWait');

const T = (s) => new Date(`2026-12-30T${s}:00Z`);
const D = (s) => new Date(s);
const wait = (o) => noShowWait({ graceMinutes: 15, windowStart: T('12:00'), windowEnd: T('13:00'), now: new Date(o.arrivedAt).getTime(), ...o });
const is = (r, allowed, reason, beforeWindow = false) => {
  assert.strictEqual(new Date(r.allowedAt).toISOString(), D(allowed).toISOString());
  assert.strictEqual(r.reason, reason);
  assert.strictEqual(r.beforeWindow, beforeWindow);
};

// Bypass off: the wait at the door, and never before the window.
is(wait({ arrivedAt: T('12:10') }), '2026-12-30T12:25:00Z', 'wait');
is(wait({ arrivedAt: T('11:00') }), '2026-12-30T12:00:00Z', 'window');
is(wait({ arrivedAt: T('11:50') }), '2026-12-30T12:05:00Z', 'wait');
is(wait({ arrivedAt: D('2026-12-29T09:00:00Z') }), '2026-12-30T12:00:00Z', 'window');
is(wait({ arrivedAt: D('2026-12-31T09:00:00Z') }), '2026-12-31T09:15:00Z', 'wait');

// Bypass on: another day or time counts from "Arrived"; early means the customer owes nothing.
is(wait({ arrivedAt: T('11:00'), bypassMinutes: 5 }), '2026-12-30T11:05:00Z', 'bypass', true);
is(wait({ arrivedAt: D('2026-12-20T09:00:00Z'), bypassMinutes: 0 }), '2026-12-20T09:00:00Z', 'bypass', true);
is(wait({ arrivedAt: D('2026-12-31T09:00:00Z'), bypassMinutes: 5 }), '2026-12-31T09:05:00Z', 'bypass');
is(wait({ arrivedAt: T('11:58'), bypassMinutes: 5 }), '2026-12-30T12:03:00Z', 'bypass');
// Inside the window the policy's wait stays; a long bypass never makes the wait longer.
is(wait({ arrivedAt: T('12:10'), bypassMinutes: 5 }), '2026-12-30T12:25:00Z', 'wait');
is(wait({ arrivedAt: T('11:00'), bypassMinutes: 600 }), '2026-12-30T12:00:00Z', 'window');
is(wait({ arrivedAt: D('2026-12-31T09:00:00Z'), bypassMinutes: 600 }), '2026-12-31T09:15:00Z', 'wait');
// Allowed early, but pressed once the window is open: an ordinary no-show.
is(wait({ arrivedAt: T('11:00'), bypassMinutes: 5, now: T('12:10').getTime() }), '2026-12-30T11:05:00Z', 'bypass');
// No window on the order.
is(noShowWait({ arrivedAt: T('11:00'), graceMinutes: 0, bypassMinutes: 5 }), '2026-12-30T11:00:00Z', 'wait');
console.log('noShowWait.test.js passed');
