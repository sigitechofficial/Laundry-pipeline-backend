'use strict';

/**
 * Shares one driver's position with every customer of their round who may see the van.
 *
 * The driver app writes its GPS under the trip the server calls current (and an older app under
 * whichever trip it was opened for). The customer after that stop is allowed to watch the van
 * too (runtime setting driverRoundVanStops), but nothing writes into their trip. So the server
 * listens to the driver's started trips and copies the newest position into the other trips
 * that may show it. Only the position: the road line leads to another customer's door.
 *
 * Copies carry `via` (the trip they came from) and are never copied again. A copy older than
 * what a trip already shows is skipped, so two sources never make the van jump back.
 * Rounds tell this module what to do (driverRoundService.refresh); nothing here decides who may
 * see the driver. With no RTDB configured every call is a no-op.
 */

const firebaseProjects = require('./firebaseProjects');
const rtdbAccess = require('./rtdbAccess');

const LIVE_TRACKING_ROOT = 'liveTracking';

/** driverId -> { sources: Set, targets: Set, detach: Map<bookingId, fn> } */
const rounds = new Map();
/** bookingId -> newest fix time this module has seen or written there */
const newest = new Map();

const fixTime = (fix) => Number(fix && fix.updatedAt) || 0;

function isFix(value) {
  return Boolean(value) && typeof value === 'object'
    && Number.isFinite(Number(value.lat)) && Number.isFinite(Number(value.lng));
}

function projectIds() {
  return firebaseProjects.readyProjects().map((p) => p.projectId);
}

async function writeEverywhere(bookingId, value) {
  const path = `${LIVE_TRACKING_ROOT}/${bookingId}/location`;
  await Promise.all(projectIds().map(async (projectId) => {
    try {
      await rtdbAccess.guarded(projectId, 'round mirror', (db) => db.ref(path).set(value));
    } catch (err) {
      if (err.code !== 'RTDB_CIRCUIT_OPEN') {
        console.warn(`[liveTrackingRoundMirror] ${path} -> ${projectId} failed:`, err.message);
      }
    }
  }));
}

/** The driver sent a position under `sourceId`: hand it to every other trip that may show it. */
async function onSourceFix(driverId, sourceId, value) {
  if (!isFix(value) || value.via != null) return;
  const at = fixTime(value);
  const seen = newest.get(sourceId) || 0;
  // Older than what this trip already showed (a late copy from another project).
  if (at && at < seen) return;
  newest.set(sourceId, Math.max(at, seen));
  const round = rounds.get(driverId);
  if (!round) return;
  const writes = [];
  for (const targetId of round.targets) {
    if (targetId === sourceId) continue;
    if (at && at <= (newest.get(targetId) || 0)) continue;
    newest.set(targetId, at);
    const copy = { ...value, via: sourceId };
    writes.push(writeEverywhere(targetId, copy).then(async () => {
      // Taken off the list while this was on its way: the map must not keep it.
      const now = rounds.get(driverId);
      if (!now || !now.targets.has(targetId)) await writeEverywhere(targetId, null);
    }));
  }
  await Promise.all(writes);
}

function listen(driverId, bookingId) {
  const offs = [];
  for (const projectId of projectIds()) {
    let db;
    try {
      db = firebaseProjects.databaseFor(projectId);
    } catch (_) {
      db = null;
    }
    if (!db) continue;
    const ref = db.ref(`${LIVE_TRACKING_ROOT}/${bookingId}/location`);
    const onValue = (snap) => {
      onSourceFix(driverId, bookingId, snap.val()).catch((err) => {
        console.warn(`[liveTrackingRoundMirror] booking=${bookingId}:`, err.message);
      });
    };
    const onError = (err) => {
      console.warn(`[liveTrackingRoundMirror] listen booking=${bookingId} failed:`, err.message);
    };
    ref.on('value', onValue, onError);
    offs.push(() => ref.off('value', onValue));
  }
  return () => offs.forEach((off) => {
    try { off(); } catch (_) { /* already gone */ }
  });
}

/**
 * What one driver's round needs now.
 * @param {number} driverId
 * @param {{ sources: number[], targets: number[] }} plan sources: trips set off to (the driver
 *   may write under any of them); targets: trips whose customer may see the van
 */
function setRound(driverId, { sources = [], targets = [] } = {}) {
  const id = Number(driverId);
  const wantSources = new Set(sources.map(Number));
  const wantTargets = new Set(targets.map(Number));
  // One trip showing what its own driver writes there needs no copies.
  const only = wantSources.size === 1 && wantTargets.size === 1
    && [...wantSources][0] === [...wantTargets][0];
  const needed = wantSources.size > 0 && wantTargets.size > 0 && !only;
  if (!needed || projectIds().length === 0) {
    stopRound(id);
    return { active: false };
  }
  let round = rounds.get(id);
  if (!round) {
    round = { sources: new Set(), targets: new Set(), detach: new Map() };
    rounds.set(id, round);
  }
  round.targets = wantTargets;
  for (const [bookingId, off] of round.detach) {
    if (!wantSources.has(bookingId)) {
      off();
      round.detach.delete(bookingId);
    }
  }
  round.sources = wantSources;
  for (const bookingId of wantSources) {
    if (!round.detach.has(bookingId)) round.detach.set(bookingId, listen(id, bookingId));
  }
  return { active: true, sources: [...wantSources], targets: [...wantTargets] };
}

function stopRound(driverId) {
  const round = rounds.get(Number(driverId));
  if (!round) return false;
  for (const off of round.detach.values()) off();
  rounds.delete(Number(driverId));
  return true;
}

/** Forget a trip that is over (its numbers are not reused for another trip of the same order). */
function forgetTrip(bookingId) {
  newest.delete(Number(bookingId));
}

function stopAll() {
  for (const id of [...rounds.keys()]) stopRound(id);
  newest.clear();
}

function activeRounds() {
  return [...rounds.entries()].map(([driverId, r]) => ({
    driverId,
    sources: [...r.sources],
    targets: [...r.targets],
  }));
}

module.exports = { setRound, stopRound, stopAll, forgetTrip, activeRounds, onSourceFix };
