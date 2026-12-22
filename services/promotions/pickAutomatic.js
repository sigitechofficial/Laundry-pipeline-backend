'use strict';

const worthMinor = (a) => (a ? (a.totalSavingMinor || 0) + (a.cashbackMinor || 0) : 0);
const totalWorth = (applied) => applied.reduce((sum, a) => sum + worthMinor(a), 0);

/**
 * Pick the automatic promotions an edit brings onto the order.
 * @param {{ candidateIds: number[], heldIds: number[], codeIds: number[],
 *   price: (ids: number[]) => Promise<Array>, priceBefore: (ids: number[]) => Promise<Array> }} p
 *   price / priceBefore = the applied offers on the lines after / before the edit
 * @returns {Promise<Array>} the applied entries to hold
 */
async function pickAutomatic({ candidateIds, heldIds, codeIds, price, priceBefore }) {
  let kept = [];
  let current = await price(heldIds);
  const codesWorking = codeIds.filter((id) => current.some((a) => Number(a.promotionId) === id));
  for (const id of candidateIds) {
    const applied = await price([...heldIds, ...kept, id]);
    const mine = applied.find((a) => Number(a.promotionId) === id);
    if (!worthMinor(mine)) continue;
    if (codesWorking.some((codeId) => !applied.some((a) => Number(a.promotionId) === codeId))) continue;
    if (totalWorth(applied) <= totalWorth(current)) continue;
    const alone = (list) => worthMinor(list.find((a) => Number(a.promotionId) === id));
    if (alone(await price([id])) <= alone(await priceBefore([id]))) continue;
    kept = [...kept, id];
    current = applied;
  }
  return current.filter((a) => kept.includes(Number(a.promotionId)));
}

module.exports = { pickAutomatic };
