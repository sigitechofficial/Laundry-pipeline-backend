'use strict';

/**
 * Bag tags carry a QR with https://www.justdrycleans.com/t/<orderTrackId>/<bag>.
 * The agent app also sends a bare order number (typed, or a 1-D barcode) and its
 * own scheme justdrycleansagent://t/<orderTrackId>/<bag>.
 *
 * Receipts carry https://www.justdrycleans.com/r/<orderTrackId> (the customer's link; the
 * agent app's scanner reads it too).
 *
 * parseBagTagCode(raw) → { orderTrackId, bookingId, bag } or null when the text
 * is not one of those forms (other sites, customer invite links, junk).
 */

const TRACK_RE = /^(\d{1,10})-\d{4,10}$/;
const WEB_HOSTS = new Set(['www.justdrycleans.com', 'justdrycleans.com']);
const APP_SCHEME = 'justdrycleansagent:';
const MAX_LEN = 300;
const MAX_BAG = 999;

function trackParts(value) {
    const m = TRACK_RE.exec(String(value || '').trim());
    if (!m) return null;
    const bookingId = Number(m[1]);
    if (!Number.isSafeInteger(bookingId) || bookingId <= 0) return null;
    return { orderTrackId: m[0], bookingId };
}

function bagNumber(value) {
    if (value == null || value === '') return null;
    if (!/^\d{1,3}$/.test(value)) return undefined; // present but not a bag number
    const n = Number(value);
    return n >= 1 && n <= MAX_BAG ? n : undefined;
}

function safeDecode(s) {
    try {
        return decodeURIComponent(s);
    } catch (_e) {
        return null;
    }
}

function fromSegments(segments) {
    const parts = segments.filter((s) => s !== '').map(safeDecode);
    if (parts.some((p) => p == null)) return null;
    if (parts.length < 1 || parts.length > 2) return null;
    const track = trackParts(parts[0]);
    if (!track) return null;
    const bag = bagNumber(parts[1]);
    if (bag === undefined) return null;
    return { ...track, bag };
}

function parseBagTagCode(raw) {
    if (typeof raw !== 'string') return null;
    const text = raw.trim();
    if (!text || text.length > MAX_LEN) return null;

    const bare = trackParts(text);
    if (bare) return { ...bare, bag: null };

    let url;
    try {
        url = new URL(text);
    } catch (_e) {
        return null;
    }
    const protocol = url.protocol.toLowerCase();
    if (protocol === 'https:' || protocol === 'http:') {
        if (!WEB_HOSTS.has(url.hostname.toLowerCase())) return null;
        if (url.username || url.password || url.port) return null;
        const segments = url.pathname.split('/').slice(1);
        if (segments[0] === 't') return fromSegments(segments.slice(1));
        // Receipt QR: /r/<orderTrackId> (no bag).
        if (segments[0] === 'r') {
            const r = fromSegments(segments.slice(1));
            return r && r.bag == null ? r : null;
        }
        return null;
    }
    if (protocol === APP_SCHEME) {
        // justdrycleansagent://t/<track>/<bag> → host "t", path "/<track>/<bag>"
        if (url.hostname.toLowerCase() !== 't') return null;
        return fromSegments(url.pathname.split('/').slice(1));
    }
    return null;
}

/** The text printed in a bag tag's QR. */
function bagTagUrl(orderTrackId, bag) {
    const track = trackParts(orderTrackId);
    if (!track) return null;
    const n = bagNumber(bag == null ? '' : String(bag));
    return `https://www.justdrycleans.com/t/${track.orderTrackId}${n ? `/${n}` : ''}`;
}

/** The text printed in a receipt's QR. */
function receiptUrl(orderTrackId) {
    const track = trackParts(orderTrackId);
    return track ? `https://www.justdrycleans.com/r/${track.orderTrackId}` : null;
}

module.exports = { parseBagTagCode, bagTagUrl, receiptUrl, TRACK_RE };
