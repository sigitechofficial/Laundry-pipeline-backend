'use strict';

/**
 * A driver's round: the collections and deliveries they do one after the other, and what each
 * customer may be told about it. Pure functions; the rows and side effects are in
 * services/shared/driverRoundService.js.
 *
 * The customer the driver is heading to now sees the van, the road and an exact ETA. The next
 * customers (runtime setting driverRoundVanStops, counting the current one) see the van too, with
 * how many stops come first and a time window, but never the road: it ends at another customer's
 * door. Everyone after them gets the count and the window only: a van seen driving around for an
 * hour looks lost.
 */

const PHASE = Object.freeze({ PLANNED: 'planned', ON_THE_WAY: 'on_the_way', ARRIVED: 'arrived' });

/**
 * What a stop's customer is shown:
 * live     the driver is heading to them: van, road, ETA
 * next     no stop before them, but the driver has not set off to them yet
 * waiting  other stops come first
 * arrived  the driver is at the address
 * scheduled  the order is in nobody's round yet
 */
const STATE = Object.freeze({ LIVE: 'live', NEXT: 'next', WAITING: 'waiting', ARRIVED: 'arrived', SCHEDULED: 'scheduled' });

const PHASE_OF_STATUS = Object.freeze({
  3: { leg: 'pickup', phase: PHASE.PLANNED },
  4: { leg: 'pickup', phase: PHASE.ON_THE_WAY },
  5: { leg: 'pickup', phase: PHASE.ARRIVED },
  12: { leg: 'delivery', phase: PHASE.PLANNED },
  13: { leg: 'delivery', phase: PHASE.ON_THE_WAY },
  14: { leg: 'delivery', phase: PHASE.ARRIVED },
});

const MINUTE = 60 * 1000;
/** An order left at "arrived" must not hold up the customers after it for ever. */
const ARRIVED_HOLDS_FOR = 45 * MINUTE;
/** Used until the driver's phone has sent a position or a road time. */
const UNKNOWN_DRIVE_SECONDS = 15 * 60;
/** Straight line to road, and an average speed in UK town traffic (about 17 mph). */
const ROAD_FACTOR = 1.35;
const TOWN_METERS_PER_SECOND = 7.6;
const PARKING_SECONDS = 120;
const ROUND_WINDOW_TO = 10 * MINUTE;

function phaseOf(statusId) {
  return PHASE_OF_STATUS[Number(statusId)] || null;
}

const ms = (value) => {
  if (value == null) return null;
  const n = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(n) ? n : null;
};

function haversineMeters(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2
    + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

const hasPoint = (p) => Boolean(p) && Number.isFinite(p.lat) && Number.isFinite(p.lng);

/** Driving time guessed from the straight line; null when a place is unknown. */
function estimateDriveSeconds(from, to) {
  if (!hasPoint(from) || !hasPoint(to)) return null;
  return Math.round((haversineMeters(from, to) * ROAD_FACTOR) / TOWN_METERS_PER_SECOND) + PARKING_SECONDS;
}

const bySlot = (a, b) => (ms(a.slotFrom) ?? Infinity) - (ms(b.slotFrom) ?? Infinity)
  || (ms(a.slotTo) ?? Infinity) - (ms(b.slotTo) ?? Infinity)
  || a.bookingId - b.bookingId;
const byPosition = (a, b) => a.position - b.position || a.bookingId - b.bookingId;

/** The stops still to do, in order. A stop the driver has plainly left no longer counts. */
function openStops(stops, now = Date.now()) {
  const left = (stop) => {
    if (stop.phase !== PHASE.ARRIVED) return false;
    const arrived = ms(stop.arrivedAt);
    if (arrived == null) return false;
    return now - arrived > ARRIVED_HOLDS_FOR
      || stops.some((other) => other !== stop
        && (other.phase === PHASE.ON_THE_WAY ? (ms(other.startedAt) ?? 0) > arrived
          : other.phase === PHASE.ARRIVED && (ms(other.arrivedAt) ?? 0) > arrived));
  };
  return stops.filter((stop) => !left(stop)).sort(byPosition);
}

/**
 * The order after the driver taps "I'm on the way" for `bookingId`: it goes before everything
 * not set off to yet. Among the trips already started, a driver who set the order keeps it; one
 * who only taps order after order gets them by booked time.
 * @returns {number[]} booking ids in order
 */
function orderAfterSettingOff(stops, bookingId) {
  const sorted = [...stops].sort(byPosition);
  const started = sorted.filter((s) => s.bookingId !== bookingId && s.phase !== PHASE.PLANNED);
  const planned = sorted.filter((s) => s.bookingId !== bookingId && s.phase === PHASE.PLANNED);
  const self = stops.find((s) => s.bookingId === bookingId);
  if (!self) return sorted.map((s) => s.bookingId);
  const goesBefore = (other) => {
    if (other.phase === PHASE.ARRIVED) return false;
    if (self.placed && other.placed) return self.position < other.position;
    return (ms(self.slotFrom) ?? Infinity) < (ms(other.slotFrom) ?? Infinity);
  };
  const at = started.findIndex(goesBefore);
  const front = [...started];
  front.splice(at === -1 ? front.length : at, 0, self);
  return [...front, ...planned].map((s) => s.bookingId);
}

/** The order the driver asked for; started trips they left out stay, after the ones named. */
function orderAsAsked(stops, bookingIds) {
  const asked = bookingIds.map(Number);
  const kept = [...stops].sort(byPosition)
    .filter((s) => !asked.includes(s.bookingId) && s.phase !== PHASE.PLANNED)
    .map((s) => s.bookingId);
  return [...asked, ...kept];
}

/**
 * The window told to the customer: wider for later stops, on round ten minutes, never before
 * their booked time. The last one told is kept while it still holds, so it does not jump about.
 */
function windowFor(arrival, stop, stopsBefore) {
  const half = (15 + 5 * Math.min(3, Math.max(0, stopsBefore - 1))) * MINUTE;
  const toldFrom = ms(stop.windowFrom);
  const toldTo = ms(stop.windowTo);
  if (toldFrom != null && toldTo != null
    && arrival >= toldFrom && arrival <= toldTo
    && toldTo - toldFrom <= 2 * half + 2 * ROUND_WINDOW_TO) {
    return { from: toldFrom, to: toldTo };
  }
  const slotFrom = ms(stop.slotFrom);
  let from = Math.floor((arrival - half) / ROUND_WINDOW_TO) * ROUND_WINDOW_TO;
  if (slotFrom != null && arrival >= slotFrom) from = Math.max(from, slotFrom);
  const to = Math.max(
    Math.ceil((arrival + half) / ROUND_WINDOW_TO) * ROUND_WINDOW_TO,
    // A driver who waits for the booked time: still half an hour, not twenty minutes.
    from + 2 * half
  );
  return { from, to };
}

/**
 * Where every open stop stands.
 * @param {object[]} stops { bookingId, leg, phase, position, slotFrom, slotTo, point,
 *   driveSeconds, driveFromBookingId, startedAt, arrivedAt, windowFrom, windowTo }
 * @param {{ now?: number, driver?: {lat,lng}|null, routeEtaSeconds?: number|null,
 *   minutesPerStop?: number }} options `routeEtaSeconds`: to the current stop, from its live map
 */
function describeRound(stops, {
  now = Date.now(), driver = null, routeEtaSeconds = null, minutesPerStop = 5, vanStops = 1,
} = {}) {
  const open = openStops(stops, now);
  const seeing = Math.max(1, Math.floor(Number(vanStops) || 1));
  const stay = minutesPerStop * MINUTE;
  let leaves = now;
  return open.map((stop, index) => {
    const previous = open[index - 1];
    const slotFrom = ms(stop.slotFrom);
    let arrival;
    if (index === 0) {
      if (stop.phase === PHASE.ARRIVED) {
        arrival = ms(stop.arrivedAt) ?? now;
      } else {
        const drive = (stop.phase === PHASE.ON_THE_WAY ? routeEtaSeconds : null)
          ?? estimateDriveSeconds(driver, stop.point)
          ?? UNKNOWN_DRIVE_SECONDS;
        arrival = now + drive * 1000;
      }
    } else {
      const known = stop.driveFromBookingId === previous.bookingId ? stop.driveSeconds : null;
      const drive = known ?? estimateDriveSeconds(previous.point, stop.point) ?? UNKNOWN_DRIVE_SECONDS;
      arrival = leaves + drive * 1000;
    }
    // A driver who is early waits for the booked time.
    if (stop.phase !== PHASE.ARRIVED && slotFrom != null) arrival = Math.max(arrival, slotFrom);
    leaves = stop.phase === PHASE.ARRIVED ? Math.max(now + 2 * MINUTE, arrival + stay) : arrival + stay;

    let state = STATE.WAITING;
    if (stop.phase === PHASE.ARRIVED) state = STATE.ARRIVED;
    else if (index === 0) state = stop.phase === PHASE.ON_THE_WAY ? STATE.LIVE : STATE.NEXT;

    const window = state === STATE.WAITING || state === STATE.NEXT
      ? windowFor(arrival, stop, index)
      : null;
    const slotTo = ms(stop.slotTo);
    // The van is shown while the driver is heading to the first stop or standing at it (the van
    // stays where it is instead of vanishing at every address), and only to customers whose own
    // trip has started (a planned stop has no live map yet).
    const atStop = open[0].phase === PHASE.ARRIVED;
    const driving = open[0].phase === PHASE.ON_THE_WAY || atStop;
    const seesDriver = state === STATE.LIVE
      || (state === STATE.WAITING && driving && stop.phase === PHASE.ON_THE_WAY && index < seeing);
    return {
      bookingId: stop.bookingId,
      leg: stop.leg,
      phase: stop.phase,
      state,
      seesDriver,
      driverAtStop: seesDriver && state === STATE.WAITING && atStop,
      stopsBefore: index,
      arrivalAt: arrival,
      windowFrom: window ? window.from : null,
      windowTo: window ? window.to : null,
      late: Boolean(window && slotTo != null && window.from > slotTo),
    };
  });
}

/**
 * The customer's part of it: a count and times only, nothing about the other stops. `window`
 * is the text to show, on the order's own clock whatever the phone is set to.
 */
function customerView(entry, timeZone) {
  if (!entry) return null;
  const { state, stopsBefore, windowFrom, windowTo, late } = entry;
  return {
    state,
    stopsBefore,
    windowFrom,
    windowTo,
    window: windowText(entry, timeZone),
    late,
    // Apps before this field hide the van for every waiting customer, as they always did.
    seesDriver: Boolean(entry.seesDriver),
    // Watching, and the driver is at the address before theirs: the van stands still there.
    driverAtStop: Boolean(entry.driverAtStop),
  };
}

/** Where the driver is, is not this customer's to see. */
const hidesDriver = (view) => Boolean(view)
  && (view.state === STATE.WAITING || view.state === STATE.NEXT)
  && view.seesDriver !== true;

/** The road line and its ETA belong to the stop the driver is heading to, nobody else. */
const hidesRoute = (view) => Boolean(view) && (view.state === STATE.WAITING || view.state === STATE.NEXT);

const stopsText = (n) => `${n} ${n === 1 ? 'stop' : 'stops'} before you`;

/** "11:40 to 12:10" on the booking's own clock. */
function windowText(view, timeZone) {
  if (!view || view.windowFrom == null || view.windowTo == null) return null;
  const clock = new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: timeZone || 'Europe/London',
  });
  return `${clock.format(view.windowFrom)} to ${clock.format(view.windowTo)}`;
}

/** Push for a customer whose stop is in the round but not first; null when nothing to say. */
function waitingMessage(view, leg) {
  if (!view || view.state !== STATE.WAITING) return null;
  return {
    title: leg === 'delivery' ? 'Out for delivery' : 'Your driver is out',
    body: `${leg === 'delivery' ? 'Your laundry is on its way' : 'We are coming to collect your laundry'}: ${stopsText(view.stopsBefore)}.${view.window ? ` Expected ${view.window}.` : ''}`,
  };
}

/** Push for a customer who can now watch the van, with a stop or more still before theirs. */
function followingMessage(view, leg) {
  if (!view || view.state !== STATE.WAITING || view.seesDriver !== true) return null;
  return {
    title: view.stopsBefore <= 1 ? 'Your driver is nearly with you' : 'Follow your driver live',
    body: `${leg === 'delivery' ? 'Your laundry is on its way' : 'We are coming to collect your laundry'}: ${stopsText(view.stopsBefore)}. You can follow your driver live in the app.${view.window ? ` Expected ${view.window}.` : ''}`,
  };
}

const nextMessage = (leg) => ({
  title: "You're next",
  body: leg === 'delivery'
    ? 'Your driver is on the way to you with your laundry. Follow them live in the app.'
    : 'Your driver is on the way to collect your laundry. Follow them live in the app.',
});

module.exports = {
  PHASE,
  STATE,
  ARRIVED_HOLDS_FOR,
  phaseOf,
  estimateDriveSeconds,
  openStops,
  orderBySlot: (stops) => [...stops].sort(bySlot),
  orderAfterSettingOff,
  orderAsAsked,
  describeRound,
  customerView,
  hidesDriver,
  hidesRoute,
  windowText,
  waitingMessage,
  followingMessage,
  nextMessage,
};
