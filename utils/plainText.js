'use strict';

/**
 * Plain text for admin-written fields (offer names, notes, banner text, codes): letters
 * (including accented Latin), numbers and normal punctuation such as £ € % & – “ ” ’ …
 * Emoji, arrows and other symbols are not accepted (decided 2026-12-23). The rule is the
 * Windows-1252 set the live database stores for these tables, so nothing accepted here can
 * fail to save. The admin panel applies the same rule while typing
 * (Laundry-service-admin-panel src/utilities/plainText.js).
 */

const { ValidationError } = require('../middlewares/universalErrorHandler');

// Windows-1252 characters above 0xFF (the rest of the set is U+0000–U+00FF).
const CP1252_EXTRA = new Set('€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ');

function isAllowedChar(ch) {
  const code = ch.codePointAt(0);
  return code <= 0xff || CP1252_EXTRA.has(ch);
}

/** The characters (each once, in order) that plain text doesn't allow. */
function unsupportedChars(text) {
  if (typeof text !== 'string' || !text) return [];
  const seen = new Set();
  for (const ch of text) if (!isAllowedChar(ch)) seen.add(ch);
  return [...seen];
}

/** "internalNotes" → "Internal notes". */
function fieldLabel(name) {
  const words = String(name || 'This field')
    .replace(/_/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function plainTextMessage(label, chars) {
  const shown = chars.slice(0, 5).join(' ');
  return `${label} can't contain emoji or special symbols (${shown}). Use letters, numbers and normal punctuation.`;
}

/** Throws a 400 naming the first field with emoji or symbols. fields: { name: value }. */
function assertPlainText(fields, labels = {}) {
  for (const [name, value] of Object.entries(fields || {})) {
    const chars = unsupportedChars(value);
    if (chars.length) {
      throw new ValidationError(plainTextMessage(labels[name] || fieldLabel(name), chars), {
        field: name,
        code: 'TEXT_HAS_SYMBOLS',
      });
    }
  }
}

const TEXT_TYPES = new Set(['STRING', 'TEXT', 'CHAR', 'CITEXT']);

/** The model's plain-text columns (JSON, ENUM, numbers and dates are left out). */
function textAttributes(model) {
  return Object.entries(model.rawAttributes || {})
    .filter(([, attr]) => attr && attr.type && TEXT_TYPES.has(attr.type.key))
    .map(([name]) => name);
}

/**
 * Every write to the model (create, save, update, bulk create / update) refuses emoji and
 * symbols in its text columns. Only the values being written are checked.
 */
function guardPlainText(model, labels = {}) {
  const columns = new Set(textAttributes(model));
  const pickText = (values, onlyKeys) => {
    const out = {};
    for (const key of onlyKeys || Object.keys(values || {})) {
      if (columns.has(key) && typeof values[key] === 'string') out[key] = values[key];
    }
    return out;
  };
  const checkInstance = (instance) => {
    const changed = instance.isNewRecord ? null : instance.changed() || [];
    assertPlainText(pickText(instance.dataValues, changed), labels);
  };
  model.addHook('beforeCreate', 'plainText', checkInstance);
  model.addHook('beforeUpdate', 'plainText', checkInstance);
  model.addHook('beforeBulkCreate', 'plainText', (instances) => instances.forEach(checkInstance));
  model.addHook('beforeBulkUpdate', 'plainText', (options) => {
    assertPlainText(pickText(options.attributes, options.fields), labels);
  });
  return model;
}

/** Models with admin-written text. */
const PLAIN_TEXT_MODELS = [
  'promotion',
  'campaign',
  'couponCode',
  'coupon',
  'banner',
  'promotionZoneOverride',
  'referralProgram',
  'customerReferral',
];

module.exports = {
  unsupportedChars,
  assertPlainText,
  plainTextMessage,
  fieldLabel,
  textAttributes,
  guardPlainText,
  PLAIN_TEXT_MODELS,
};
