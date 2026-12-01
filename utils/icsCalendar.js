'use strict';

/**
 * iCalendar (RFC 5545) for order pickups and deliveries: the .ics attached to
 * emails and the shop / driver subscription feeds. Pure: events in, text out.
 *
 * Event: { uid, start: Date, end: Date, summary, description?, location?,
 *          status?: 'CONFIRMED' | 'CANCELLED', alarmMinutes? }
 * Times are written in UTC (…Z), so every calendar shows them in its own zone.
 */

const PRODID = '-//Just Dry Cleans//Orders//EN';

/** Text value escaping (RFC 5545 3.3.11). */
function escapeText(value) {
    return String(value ?? '')
        .replace(/\\/g, '\\\\')
        .replace(/;/g, '\\;')
        .replace(/,/g, '\\,')
        .replace(/\r?\n/g, '\\n');
}

/** Lines longer than 75 octets are folded (continuation lines start with a space). */
function foldLine(line) {
    const bytes = Buffer.from(line, 'utf8');
    if (bytes.length <= 75) return line;
    const parts = [];
    let current = '';
    let size = 0;
    for (const ch of line) {
        const n = Buffer.byteLength(ch, 'utf8');
        const limit = parts.length === 0 ? 75 : 74; // continuation lines carry a leading space
        if (size + n > limit) {
            parts.push(current);
            current = '';
            size = 0;
        }
        current += ch;
        size += n;
    }
    if (current) parts.push(current);
    return parts.map((p, i) => (i === 0 ? p : ` ${p}`)).join('\r\n');
}

/** ;CN="Name" (quoted parameter value; quotes and controls dropped). */
function cnParam(name) {
    const v = String(name || '').replace(/["\r\n\t]/g, '').trim();
    return v ? `;CN="${v}"` : '';
}

/** 2026-12-01T13:00:00.000Z -> 20261201T130000Z */
function utcStamp(date) {
    const d = date instanceof Date ? date : new Date(date);
    return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

/**
 * @param {object[]} events
 * @param {object} [opts]
 * @param {'PUBLISH'|'REQUEST'|'CANCEL'} [opts.method] PUBLISH for feeds and the
 *   first email; REQUEST for an update; CANCEL to remove the events.
 * @param {number} [opts.sequence] increases with every change of the same events
 * @param {string} [opts.name] calendar name (feeds)
 * @param {{email:string,name?:string}} [opts.organizer]
 * @param {{email:string,name?:string}|null} [opts.attendee] the customer (emails)
 * @param {Date} [opts.now]
 */
function buildIcs(events, opts = {}) {
    const method = opts.method || 'PUBLISH';
    const now = opts.now || new Date();
    const lines = [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        `PRODID:${PRODID}`,
        'CALSCALE:GREGORIAN',
        `METHOD:${method}`,
    ];
    if (opts.name) {
        lines.push(`X-WR-CALNAME:${escapeText(opts.name)}`);
        lines.push('X-PUBLISHED-TTL:PT1H');
        lines.push('REFRESH-INTERVAL;VALUE=DURATION:PT1H');
    }
    for (const e of events || []) {
        const cancelled = method === 'CANCEL' || e.status === 'CANCELLED';
        lines.push('BEGIN:VEVENT');
        lines.push(`UID:${e.uid}`);
        lines.push(`DTSTAMP:${utcStamp(now)}`);
        lines.push(`DTSTART:${utcStamp(e.start)}`);
        lines.push(`DTEND:${utcStamp(e.end)}`);
        lines.push(`SEQUENCE:${Number.isInteger(opts.sequence) ? opts.sequence : 0}`);
        lines.push(`SUMMARY:${escapeText(e.summary)}`);
        if (e.description) lines.push(`DESCRIPTION:${escapeText(e.description)}`);
        if (e.location) lines.push(`LOCATION:${escapeText(e.location)}`);
        if (opts.organizer?.email) {
            lines.push(`ORGANIZER${cnParam(opts.organizer.name)}:mailto:${opts.organizer.email}`);
        }
        if (opts.attendee?.email) {
            lines.push(
                `ATTENDEE${cnParam(opts.attendee.name)};ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED;RSVP=FALSE:mailto:${opts.attendee.email}`
            );
        }
        lines.push(`STATUS:${cancelled ? 'CANCELLED' : 'CONFIRMED'}`);
        lines.push('TRANSP:OPAQUE');
        if (!cancelled && e.alarmMinutes) {
            lines.push('BEGIN:VALARM');
            lines.push('ACTION:DISPLAY');
            lines.push(`DESCRIPTION:${escapeText(e.summary)}`);
            lines.push(`TRIGGER:-PT${Number(e.alarmMinutes)}M`);
            lines.push('END:VALARM');
        }
        lines.push('END:VEVENT');
    }
    lines.push('END:VCALENDAR');
    return `${lines.map(foldLine).join('\r\n')}\r\n`;
}

module.exports = { buildIcs, escapeText, foldLine, utcStamp };
