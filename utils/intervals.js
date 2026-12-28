'use strict';

/** Stretches of time as [[from, to]] in milliseconds. `union` gives them sorted and without overlap. */

function union(list) {
  const out = [];
  for (const [from, to] of [...list].filter(([a, b]) => b > a).sort((a, b) => a[0] - b[0])) {
    const last = out[out.length - 1];
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

/** The part of `list` not covered by `minus` (both from union). */
function subtract(list, minus) {
  let rest = list.map((x) => [...x]);
  for (const [a, b] of minus) {
    rest = rest.flatMap(([from, to]) => {
      if (b <= from || a >= to) return [[from, to]];
      return [[from, a], [b, to]].filter(([x, y]) => y > x);
    });
  }
  return rest;
}

const clip = (list, from, to) => list
  .map(([a, b]) => [Math.max(a, from), Math.min(b, to)])
  .filter(([a, b]) => b > a);

const overlap = (list, other) => subtract(list, subtract(list, other));

const lengthOf = (list) => list.reduce((sum, [a, b]) => sum + (b - a), 0);

module.exports = { union, subtract, clip, overlap, lengthOf };
