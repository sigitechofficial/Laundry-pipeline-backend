'use strict';
const assert = require('assert');
const { buildPreferenceLinesByService, valueLabel } = require('./printLabelPreferences');

const declared = [
  {
    serviceId: 1,
    serviceInstruction: 'Hang dry please',
    selectedServicePreferences: [
      { preferenceType: { name: 'Wash Type' }, preferenceValueId: 10, preferenceValue: { value: 'Mixed Wash (£19.50 / 6kg)' }, parentPreferenceValueId: null, preferenceInstruction: 'Whites separate' },
      { preferenceType: { name: 'Wash Tempreture' }, preferenceValueId: 20, preferenceValue: { value: '30 °C' }, parentPreferenceValueId: 10 },
      { preferenceType: { name: 'Detergent' }, preferenceValueId: 30, preferenceValue: { value: 'Bio soap' }, parentPreferenceValueId: 10 },
      { preferenceType: { name: 'Wash Type' }, preferenceValueId: 11, preferenceValue: { value: 'Separate Wash (£25 / 6kg)' }, parentPreferenceValueId: null },
      { preferenceType: { name: 'Wash Tempreture' }, preferenceValueId: 21, preferenceValue: { value: '60 °C' }, parentPreferenceValueId: 11 },
    ],
  },
  { serviceId: 3, serviceInstruction: '', selectedServicePreferences: [{ preferenceType: { name: 'Finish' }, preferenceValueId: 40, preferenceValue: { value: 'On hanger' }, parentPreferenceValueId: null }] },
];
const linesFor = buildPreferenceLinesByService(declared);

assert.strictEqual(valueLabel('Mixed Wash (£19.50 / 6kg)'), 'Mixed Wash');
assert.deepStrictEqual(linesFor(1, 'Mixed wash'), ['Mixed Wash: 30 °C, Bio soap', 'Note: Whites separate', 'Instructions: Hang dry please']);
assert.deepStrictEqual(linesFor(1, 'Separate wash'), ['Separate Wash: 60 °C', 'Instructions: Hang dry please']);
assert.deepStrictEqual(linesFor(1, 'Duvets'), ['Mixed Wash: 30 °C, Bio soap', 'Note: Whites separate', 'Separate Wash: 60 °C', 'Instructions: Hang dry please']);
assert.deepStrictEqual(linesFor(3, 'Suits'), ['Finish: On hanger']);
assert.deepStrictEqual(linesFor(9, 'x'), []);
assert.deepStrictEqual(buildPreferenceLinesByService(null)(1, 'x'), []);
console.log('printLabelPreferences.test.js: all assertions passed');
