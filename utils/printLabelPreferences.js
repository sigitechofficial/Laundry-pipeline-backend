'use strict';

/**
 * Garment tag lines for what the customer chose in the app for a service: wash type with
 * its temperature / detergent, other preference types, and the instructions they typed.
 * Printed bold on the shop's tags so the shop floor sees them on every garment.
 */

const clean = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim();

/** "Mixed Wash (£19.50 / 6kg)" → "Mixed Wash": the price note is not for the tag. */
function valueLabel(raw) {
    return clean(raw).replace(/\s*\([^)]*\d[^)]*\)\s*$/, '').trim();
}

const norm = (v) => valueLabel(v).toLowerCase().replace(/[^a-z0-9]+/g, '');

/**
 * Groups one declared service's preferences: top-level choices (wash type etc.) with the
 * choices made under them (temperature, detergent).
 * @returns {{ groups: Array<{ key: string, label: string, type: string, children: string[], notes: string[] }>, serviceNote: string|null }}
 */
function groupServicePreferences(declared) {
    const prefs = Array.isArray(declared?.selectedServicePreferences) ? declared.selectedServicePreferences : [];
    const groups = [];
    const byValueId = new Map();
    for (const p of prefs) {
        if (p?.parentPreferenceValueId != null) continue;
        const label = valueLabel(p?.preferenceValue?.value);
        if (!label) continue;
        const g = {
            key: norm(p?.preferenceValue?.value),
            label,
            type: clean(p?.preferenceType?.name),
            children: [],
            notes: [],
        };
        const note = clean(p?.preferenceInstruction);
        if (note) g.notes.push(note);
        groups.push(g);
        if (p.preferenceValueId != null) byValueId.set(Number(p.preferenceValueId), g);
    }
    for (const p of prefs) {
        if (p?.parentPreferenceValueId == null) continue;
        const parent = byValueId.get(Number(p.parentPreferenceValueId));
        const value = valueLabel(p?.preferenceValue?.value);
        const note = clean(p?.preferenceInstruction);
        if (!parent) {
            // Parent not in the list: still show the choice on its own.
            if (value) {
                const type = clean(p?.preferenceType?.name);
                groups.push({ key: '', label: type ? `${type}: ${value}` : value, type: '', children: [], notes: note ? [note] : [] });
            }
            continue;
        }
        if (value) parent.children.push(value);
        if (note && !parent.notes.includes(note)) parent.notes.push(note);
    }
    return { groups, serviceNote: clean(declared?.serviceInstruction) || null };
}

/** Text lines for one group: "Mixed Wash: 30 °C, Bio soap", then its notes. */
function groupLines(g) {
    const head = g.children.length
        ? `${g.label}: ${g.children.join(', ')}`
        : g.type && norm(g.type) !== norm(g.label)
            ? `${g.type}: ${g.label}`
            : g.label;
    return [head, ...g.notes.map((n) => `Note: ${n}`)];
}

/**
 * serviceId → function(categoryName) returning the tag lines for a garment of that service.
 * A garment in an invoice category named like one of the customer's wash types (category
 * "Mixed wash" ↔ "Mixed Wash") gets only that wash type; otherwise every choice for the
 * service is printed.
 */
function buildPreferenceLinesByService(declaredServices) {
    const byService = new Map();
    for (const d of Array.isArray(declaredServices) ? declaredServices : []) {
        const sid = Number(d?.serviceId);
        if (!Number.isFinite(sid)) continue;
        const { groups, serviceNote } = groupServicePreferences(d);
        const prev = byService.get(sid);
        if (prev) {
            prev.groups.push(...groups);
            if (serviceNote && !prev.serviceNotes.includes(serviceNote)) prev.serviceNotes.push(serviceNote);
        } else {
            byService.set(sid, { groups, serviceNotes: serviceNote ? [serviceNote] : [] });
        }
    }
    return (serviceId, categoryName) => {
        const entry = byService.get(Number(serviceId));
        if (!entry) return [];
        const cat = norm(categoryName);
        const matched = cat ? entry.groups.filter((g) => g.key && g.key === cat) : [];
        const groups = matched.length ? matched : entry.groups;
        const lines = groups.flatMap(groupLines);
        for (const n of entry.serviceNotes) lines.push(`Instructions: ${n}`);
        return [...new Set(lines)];
    };
}

module.exports = { buildPreferenceLinesByService, groupServicePreferences, valueLabel };
