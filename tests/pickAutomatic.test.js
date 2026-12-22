'use strict';
/**
 * Which automatic promotions an admin's edit brings onto a booked order
 * (services/promotions/pickAutomatic.js). Pure (no models), so it runs in CI.
 */
const assert = require('assert');
const { pickAutomatic } = require('../services/promotions/pickAutomatic');

/** worth: { id: [before, after] } in pence; best = offers do not combine (only the best applies). */
const pricerOf = (worth, { best = true, forced = [] } = {}) => (when) => async (ids) => {
  const list = ids.map((id) => ({ promotionId: id, totalSavingMinor: worth[id][when], cashbackMinor: 0 }))
    .filter((a) => a.totalSavingMinor > 0);
  const keep = list.filter((a) => forced.includes(a.promotionId));
  if (keep.length || !best) return keep.length ? keep : list;
  return list.sort((a, b) => b.totalSavingMinor - a.totalSavingMinor).slice(0, 1);
};
const pick = async (worth, { candidateIds, heldIds = [], codeIds = [], ...opts }) => {
  const at = pricerOf(worth, opts);
  return (await pickAutomatic({ candidateIds, heldIds, codeIds, priceBefore: at(0), price: at(1) })).map((a) => a.promotionId);
};

(async () => {
  assert.deepStrictEqual(await pick({ 1: [0, 1000] }, { candidateIds: [1] }), [1], 'the added item is in the offer');
  assert.deepStrictEqual(await pick({ 1: [0, 0] }, { candidateIds: [1] }), [], 'the added item is not in the offer');
  assert.deepStrictEqual(await pick({ 1: [500, 500] }, { candidateIds: [1] }), [], 'nothing added for the offer: old order unchanged');
  assert.deepStrictEqual(await pick({ 1: [800, 500] }, { candidateIds: [1] }), [], 'items removed: no new offer');
  assert.deepStrictEqual(await pick({ 1: [0, 500], 2: [0, 900] }, { candidateIds: [1, 2] }), [2], 'only the better one is held');
  assert.deepStrictEqual(await pick({ 1: [0, 500], 2: [0, 900] }, { candidateIds: [2, 1] }), [2], 'whatever the order');
  assert.deepStrictEqual(await pick({ 1: [0, 500], 2: [0, 900] }, { candidateIds: [1, 2], best: false }), [1, 2], 'offers that combine are both held');
  assert.deepStrictEqual(await pick({ 1: [0, 900], 7: [300, 300] }, { candidateIds: [1], heldIds: [7] }), [1], 'better than the automatic offer it holds');
  assert.deepStrictEqual(await pick({ 1: [0, 200], 7: [300, 300] }, { candidateIds: [1], heldIds: [7] }), [], 'worse than the one it holds');
  assert.deepStrictEqual(await pick({ 1: [0, 900], 7: [300, 300] }, { candidateIds: [1], heldIds: [7], codeIds: [7] }), [], 'never pushes a code out');
  assert.deepStrictEqual(await pick({ 1: [0, 900], 7: [0, 0] }, { candidateIds: [1], heldIds: [7], codeIds: [7] }), [1], 'a code that gives nothing does not block');
  console.log('pickAutomatic tests passed');
})().catch((err) => { console.error(err); process.exit(1); });
