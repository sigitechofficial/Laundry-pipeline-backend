'use strict';

/**
 * The name customers and shop staff see for an offer. A Refer-a-friend offer's name ends in
 * "(2)", "(3)"... so each settings version is unique in admin; that number is never shown.
 */
function customerPromotionName(p) {
  if (!p?.name) return p?.name;
  return p.systemKey === 'referral' ? p.name.replace(/\s*\(\d+\)\s*$/, '') : p.name;
}

module.exports = { customerPromotionName };
