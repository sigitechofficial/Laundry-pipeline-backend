'use strict';

/**
 * utils/plainText.js: admin-written offer text takes letters, numbers and normal punctuation,
 * not emoji or symbols (2026-12-23). Also the error handler's 400 for text a column can't
 * store ("Incorrect string value"), which was a 500 "Something went wrong" on live.
 *   node tests/plainText.test.js
 */

const assert = require('assert/strict');
const { DataTypes } = require('sequelize');
const {
  unsupportedChars, assertPlainText, fieldLabel, textAttributes, guardPlainText, PLAIN_TEXT_MODELS,
} = require('../utils/plainText');
const { isUnstorableTextError, unstorableTextMessage, universalErrorHandler } = require('../middlewares/universalErrorHandler');

// What is allowed.
for (const ok of [
  'Winter offer 20% off', '£10 off first order of £20+', 'Café crème – “best” deal’s back…', '€5 • 2 × shirts ÷ 2',
  'Line one\nLine two\tTabbed', 'ÀÉÎÕÜ ñ ß ø', '', 'JDC-WIN25',
]) assert.deepEqual(unsupportedChars(ok), [], ok);
// What is not.
assert.deepEqual(unsupportedChars('Winter 😀 offer'), ['😀']);
assert.deepEqual(unsupportedChars('Referrals → Settings'), ['→']);
assert.deepEqual(unsupportedChars('👍🏽 ok 👍🏽'), ['👍', '🏽'], 'each once, skin tone too');
assert.deepEqual(unsupportedChars('❤️'), ['❤', '\uFE0F'], 'emoji presentation selector');
assert.deepEqual(unsupportedChars('✓ ★ ≥ ∞'), ['✓', '★', '≥', '∞']);
assert.deepEqual(unsupportedChars('آفر'), ['آ', 'ف', 'ر'], 'the database can not store other alphabets either');
assert.deepEqual(unsupportedChars(null), []);
assert.deepEqual(unsupportedChars(12), []);

assert.equal(fieldLabel('internalNotes'), 'Internal notes');
assert.equal(fieldLabel('name'), 'Name');
assert.equal(fieldLabel('change_note'), 'Change note');

assert.doesNotThrow(() => assertPlainText({ name: '£5 off', description: null }));
assert.throws(() => assertPlainText({ name: 'ok', internalNotes: 'Party 🎉🎉 time' }), (err) => {
  assert.equal(err.statusCode, 400);
  assert.equal(err.message, "Internal notes can't contain emoji or special symbols (🎉). Use letters, numbers and normal punctuation.");
  assert.deepEqual(err.details, { field: 'internalNotes', code: 'TEXT_HAS_SYMBOLS' });
  return true;
});
assert.throws(() => assertPlainText({ title: '🙂' }, { title: 'Banner title' }), /^ValidationError: Banner title can't/);

// The model guard: every write path, only text columns, only the values written.
function fakeModel() {
  const hooks = {};
  return {
    hooks,
    rawAttributes: {
      id: { type: DataTypes.INTEGER() },
      name: { type: DataTypes.STRING(150) },
      internalNotes: { type: DataTypes.TEXT() },
      status: { type: DataTypes.ENUM('draft', 'active') },
      benefitConfig: { type: DataTypes.JSON() },
    },
    addHook(type, name, fn) { hooks[type] = fn; },
  };
}
const model = guardPlainText(fakeModel());
assert.deepEqual(textAttributes(model), ['name', 'internalNotes']);
const fresh = (values) => ({ isNewRecord: true, dataValues: values, changed: () => Object.keys(values) });
assert.doesNotThrow(() => model.hooks.beforeCreate(fresh({ name: '£10 off', benefitConfig: { note: '😀 in JSON is not a text column' } })));
assert.throws(() => model.hooks.beforeCreate(fresh({ name: 'Sale 🔥' })), /Name can't contain emoji/);
// An edit checks only what changed, so an old value never blocks saving something else.
const old = { isNewRecord: false, dataValues: { name: 'Old ✓ name', internalNotes: 'fine' }, changed: () => ['internalNotes'] };
assert.doesNotThrow(() => model.hooks.beforeUpdate(old));
old.dataValues.internalNotes = 'now 😀';
assert.throws(() => model.hooks.beforeUpdate(old), /Internal notes/);
assert.throws(() => model.hooks.beforeBulkCreate([fresh({ name: 'a' }), fresh({ name: 'b ★' })]), /Name/);
assert.doesNotThrow(() => model.hooks.beforeBulkUpdate({ attributes: { status: 'active', systemKey: 'referral' } }));
assert.throws(() => model.hooks.beforeBulkUpdate({ attributes: { name: '→ new' } }), /Name/);

// The real models (built without a database connection, as CI has no config.json).
const fs = require('fs');
const path = require('path');
const { Sequelize } = require('sequelize');
const offline = new Sequelize('x', 'x', 'x', { dialect: 'mysql', logging: false });
const modelsDir = path.join(__dirname, '..', 'models');
const built = {};
for (const file of fs.readdirSync(modelsDir).filter((f) => f.endsWith('.js') && f !== 'index.js' && !f.includes('.test.'))) {
  const m = require(path.join(modelsDir, file))(offline, DataTypes);
  built[m.name] = m;
}
for (const name of PLAIN_TEXT_MODELS) {
  assert.ok(built[name], `model ${name} exists`);
  guardPlainText(built[name]);
  assert.ok(built[name].options.hooks.beforeCreate.some((h) => h.name === 'plainText'), `${name} is guarded`);
}
assert.ok(textAttributes(built.promotion).includes('internalNotes'));
assert.ok(textAttributes(built.promotion).includes('name'));
assert.ok(!textAttributes(built.promotion).includes('benefitType'), 'ENUM is not text');
assert.match(fs.readFileSync(path.join(modelsDir, 'index.js'), 'utf8'),
  /for \(const name of PLAIN_TEXT_MODELS\) if \(db\[name\]\) guardPlainText\(db\[name\]\);/, 'models/index.js guards them');

// The error handler: a column that can't store a character → 400 naming the field.
const live = {
  name: 'SequelizeDatabaseError',
  message: "Incorrect string value: '\\xE2\\x86\\x92 Se...' for column `sigisolutions_laundary`.`promotions`.`internalNotes` at row 1",
  parent: { code: 'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD', errno: 1366 },
};
assert.equal(isUnstorableTextError(live), true);
assert.equal(unstorableTextMessage(live),
  "Internal notes has a character that can't be saved here (such as an emoji or symbol). Remove it and try again.");
const mysql8 = { name: 'SequelizeDatabaseError', message: "Incorrect string value: '\\xF0\\x9F\\x98\\x80' for column 'name' at row 1", parent: { errno: 1366 } };
assert.match(unstorableTextMessage(mysql8), /^Name has a character/);
assert.match(unstorableTextMessage({ message: 'Incorrect string value' }), /^Some text has a character/);
assert.equal(isUnstorableTextError({ name: 'SequelizeDatabaseError', message: 'Deadlock found', parent: { errno: 1213 } }), false);
assert.equal(isUnstorableTextError(new Error('boom')), false);
assert.equal(isUnstorableTextError(null), false);

let sent;
const res = { status(c) { sent = { status: c }; return this; }, json(b) { sent.body = b; } };
const quiet = console.error; console.error = () => {};
universalErrorHandler(Object.assign(new Error(live.message), live), { originalUrl: '/admin/promotions', method: 'POST' }, res, () => {});
console.error = quiet;
assert.equal(sent.status, 400);
assert.match(sent.body.error, /^Internal notes has a character/);

console.log('plainText: all tests passed');
process.exit(0);
