'use strict';

/**
 * Does the customer's order have a service the offer can discount?
 *
 * At booking we only know the services the customer chose (Wash & Iron, Dry Clean…),
 * not the items. An offer that only discounts some services (e.g. "20% off Dry Clean")
 * would give £0 on an order without them, so the code is turned away at booking with a
 * clear message instead of looking applied.
 *
 * Pure: the caller passes the category → service map it looked up.
 */

function configOf(promo) {
  let config = promo?.benefitConfig;
  if (typeof config === 'string') {
    try { config = JSON.parse(config); } catch { config = null; }
  }
  return config && typeof config === 'object' ? config : {};
}

const ids = (list) => (Array.isArray(list) ? list : []).map(Number).filter((n) => Number.isInteger(n) && n > 0);

function targetIdsOf(promo) {
  let raw = promo?.targetIds;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { raw = []; }
  }
  return ids(raw);
}

/** Category ids whose service must be looked up for servicesOfferNeeds. */
function categoryIdsToLookUp(promo) {
  const kind = promo?.benefitType === 'category_discount' ? 'category' : promo?.targetType;
  return kind === 'category' ? targetIdsOf(promo) : [];
}

/**
 * Service ids the offer can discount, or null when any service can (or we cannot tell
 * at booking, e.g. items that are cleaned in several services).
 * @param {object} promo
 * @param {Map<number, number>} categoryServiceIds categoryId → serviceId
 */
function servicesOfferNeeds(promo, categoryServiceIds = new Map()) {
  if (!promo) return null;
  const only = ids(configOf(promo).onlyServiceIds);
  if (only.length) return only;

  const benefit = promo.benefitType;
  const target = promo.targetType;
  if (benefit === 'service_discount' || (['item_discount', 'bundle'].includes(benefit) && target === 'service')) {
    const t = targetIdsOf(promo);
    return t.length ? t : null;
  }
  if (benefit === 'category_discount' || (['item_discount', 'bundle'].includes(benefit) && target === 'category')) {
    const t = targetIdsOf(promo);
    if (!t.length) return null;
    const services = t.map((id) => Number(categoryServiceIds.get(id)));
    if (services.some((s) => !(s > 0))) return null; // a category we could not place: do not block
    return [...new Set(services)];
  }
  if (benefit === 'bundle') {
    const deals = Array.isArray(configOf(promo).deals) ? configOf(promo).deals : [];
    if (!deals.length) return null;
    const perDeal = deals.map((d) => ids(d.serviceIds));
    if (perDeal.some((s) => !s.length)) return null; // a deal open to every service
    return [...new Set(perDeal.flat())];
  }
  return null;
}

/** "Only if the order includes one of these services" rules (ALL group). */
function requiredServiceIds(promo) {
  const out = [];
  for (const c of promo?.conditions || []) {
    if (c.conditionType !== 'SERVICE' || c.logicGroup === 'ANY' || c.operator === 'not_in') continue;
    let v = c.value;
    if (typeof v === 'string') {
      try { v = JSON.parse(v); } catch { v = []; }
    }
    const list = ids(v);
    if (list.length) out.push(list);
  }
  return out;
}

/**
 * What the order is missing, or null when it fits.
 * @returns {{ kind: 'target' | 'required', serviceIds: number[] } | null}
 */
function missingService(promo, orderServiceIds, categoryServiceIds = new Map()) {
  const chosen = new Set(ids(orderServiceIds));
  if (!chosen.size) return null; // we do not know the services: decide at invoice as before
  const needs = servicesOfferNeeds(promo, categoryServiceIds);
  if (needs && !needs.some((id) => chosen.has(id))) return { kind: 'target', serviceIds: needs };
  for (const group of requiredServiceIds(promo)) {
    if (!group.some((id) => chosen.has(id))) return { kind: 'required', serviceIds: group };
  }
  return null;
}

function orList(names) {
  const xs = (names || []).filter(Boolean);
  return xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} or ${xs[xs.length - 1]}`;
}

/** Customer words for missingService(...). */
function missingServiceMessage(missing, nameOf) {
  if (!missing) return null;
  const names = orList(missing.serviceIds.map((id) => nameOf(id)));
  const what = names || 'a service this offer covers';
  return missing.kind === 'required'
    ? `This offer is only for orders that include ${what}. Add ${what} to your order to use it.`
    : `This code is for ${what} only. Add ${what} to your order to use it.`;
}

module.exports = {
  servicesOfferNeeds,
  requiredServiceIds,
  categoryIdsToLookUp,
  missingService,
  missingServiceMessage,
};
