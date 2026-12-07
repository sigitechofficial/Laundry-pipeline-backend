'use strict';

/**
 * Support tickets: was the collection / delivery on time? (pure, no database)
 *
 * A booked window is a wall-clock day and HH:mm–HH:mm in the order's operational time zone
 * (booking.operationalTimeZone, else its zone's country). The status is worked out here, on
 * the server, so the admin panel and any other client show the same thing:
 *
 *   done_on_time     completed inside [window start, window end]
 *   done_early       completed before the window start   (minutesEarly)
 *   done_late        completed after the window end      (minutesLate)
 *   done             completed, but the window is unknown (no comparison)
 *   pending          not done, the window has not started (minutesUntil = to the window start)
 *   pending_window   not done, inside the window now      (minutesLeft = to the window end)
 *   pending_late     not done, the window end has passed  (minutesLate)
 *   not_scheduled    no day or window booked
 *   cancelled        the order was cancelled before this part was done
 *
 * Early is measured against the window start, late against the window end. Both edges count
 * as on time. Minutes are rounded up, so 30 seconds late reads "1 m late", never "0 m late".
 */

const moment = require('moment-timezone');
const { slotWindowInZone } = require('../../utils/bookingPunctuality');

const STATE = Object.freeze({
  DONE_ON_TIME: 'done_on_time',
  DONE_EARLY: 'done_early',
  DONE_LATE: 'done_late',
  DONE: 'done',
  PENDING: 'pending',
  PENDING_WINDOW: 'pending_window',
  PENDING_LATE: 'pending_late',
  NOT_SCHEDULED: 'not_scheduled',
  CANCELLED: 'cancelled',
});

/** Chip colour for each state (the admin maps these to its pill tones). */
const TONE = Object.freeze({
  done_on_time: 'success',
  done_early: 'info',
  done_late: 'danger',
  done: 'success',
  pending: 'neutral',
  pending_window: 'warning',
  pending_late: 'danger',
  not_scheduled: 'neutral',
  cancelled: 'neutral',
});

const MIN = 60000;

/** 25 → "25 m", 60 → "1 h", 135 → "2 h 15 m", 1500 → "1 d 1 h". */
function formatMinutes(total) {
  const m = Math.max(0, Math.round(Number(total) || 0));
  if (m < 60) return `${m} m`;
  if (m < 24 * 60) {
    const h = Math.floor(m / 60);
    const r = m % 60;
    return r ? `${h} h ${r} m` : `${h} h`;
  }
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  return h ? `${d} d ${h} h` : `${d} d`;
}

/** "YYYY-MM-DD" from a DATEONLY / DATE column value, or null. Strings are taken as written. */
function slotDayOf(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'string') {
    const m = value.trim().match(/^(\d{4}-\d{2}-\d{2})/);
    return m ? m[1] : null;
  }
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  // Sequelize reads DATE columns at +00:00, so a stored midnight is UTC midnight.
  return d.toISOString().slice(0, 10);
}

const hhmm = (t) => (t == null ? null : String(t).trim().slice(0, 5) || null);

/**
 * Timing of one part (collection or delivery).
 * @param {object} p
 * @param {string|Date|null} p.date      booked day
 * @param {string|null} p.from           window start HH:mm[:ss]
 * @param {string|null} p.to             window end HH:mm[:ss]
 * @param {Date|string|null} p.completedAt
 * @param {string|null} p.timeZone       IANA zone of the order
 * @param {boolean} [p.cancelled]        the order is cancelled
 * @param {Date} [p.now]
 */
function legTiming({ date, from, to, completedAt, timeZone, cancelled = false, now = new Date() }) {
  const slotDay = slotDayOf(date);
  const window = slotDay ? slotWindowInZone(slotDay, hhmm(from), hhmm(to), timeZone) : null;
  const done = completedAt ? new Date(completedAt) : null;
  const doneValid = done && !Number.isNaN(done.getTime());
  const out = {
    state: null,
    label: '',
    tone: 'neutral',
    minutesEarly: 0,
    minutesLate: 0,
    minutesUntil: null,
    minutesLeft: null,
    slotDay,
    windowFrom: hhmm(from),
    windowTo: hhmm(to),
    windowStart: window ? window.start.toISOString() : null,
    windowEnd: window ? window.end.toISOString() : null,
    timeZone: timeZone || null,
    shouldBe: null,
    doneAt: doneValid ? done.toISOString() : null,
    doneAtLabel: null,
  };
  const tzOk = timeZone && moment.tz.zone(String(timeZone));
  if (slotDay) {
    const dayText = moment.tz(slotDay, 'YYYY-MM-DD', tzOk ? timeZone : 'UTC').format('ddd D MMM YYYY');
    out.shouldBe = out.windowFrom && out.windowTo ? `${dayText}, ${out.windowFrom}–${out.windowTo}` : dayText;
  }
  if (doneValid) {
    out.doneAtLabel = tzOk ? moment(done).tz(timeZone).format('ddd D MMM YYYY, HH:mm') : moment(done).utc().format('ddd D MMM YYYY, HH:mm [UTC]');
  }

  const set = (state, label) => {
    out.state = state;
    out.label = label;
    out.tone = TONE[state];
    return out;
  };

  if (doneValid) {
    if (!window) return set(STATE.DONE, 'Done');
    const t = done.getTime();
    if (t < window.start.getTime()) {
      out.minutesEarly = Math.ceil((window.start.getTime() - t) / MIN);
      return set(STATE.DONE_EARLY, `Done · ${formatMinutes(out.minutesEarly)} early`);
    }
    if (t > window.end.getTime()) {
      out.minutesLate = Math.ceil((t - window.end.getTime()) / MIN);
      return set(STATE.DONE_LATE, `Done · ${formatMinutes(out.minutesLate)} late`);
    }
    return set(STATE.DONE_ON_TIME, 'Done · on time');
  }
  if (cancelled) return set(STATE.CANCELLED, 'Cancelled');
  if (!slotDay) return set(STATE.NOT_SCHEDULED, 'Not scheduled');
  if (!window) return set(STATE.NOT_SCHEDULED, 'Not scheduled');

  const n = (now instanceof Date ? now : new Date(now)).getTime();
  if (n < window.start.getTime()) {
    out.minutesUntil = Math.ceil((window.start.getTime() - n) / MIN);
    return set(STATE.PENDING, `Pending · in ${formatMinutes(out.minutesUntil)}`);
  }
  if (n <= window.end.getTime()) {
    out.minutesLeft = Math.ceil((window.end.getTime() - n) / MIN);
    return set(STATE.PENDING_WINDOW, `Pending · in the window now, ends in ${formatMinutes(out.minutesLeft)}`);
  }
  out.minutesLate = Math.ceil((n - window.end.getTime()) / MIN);
  return set(STATE.PENDING_LATE, `Pending · late by ${formatMinutes(out.minutesLate)}`);
}

module.exports = { STATE, TONE, formatMinutes, slotDayOf, legTiming };
