import { test } from 'node:test';
import assert from 'node:assert/strict';
import { convertTank, DEFAULT_LPG_DENSITY, isTankMeter, storageUnit, supportsUtilityTariff } from './meters.js';
import { tankUnitLabel, unitsFor } from './units.js';

test('litres become kilograms with the density and back', () => {
  assert.equal(convertTank(10, 'l', 0.5), 5);
  assert.equal(convertTank(5, 'kg', 0.5), 10);
});

test('the default density is used when a gas tank has none', () => {
  assert.equal(convertTank(11, 'kg', DEFAULT_LPG_DENSITY), 11 / 0.54);
});


test('wood pellets use kilograms and split firewood uses stacked cubic metres', () => {
  const t = () => 'day';
  assert.deepEqual(unitsFor('pellets', t), { unit: 'kg', dayUnit: 'kg/day', digits: 2 });
  assert.deepEqual(unitsFor('firewood', t), { unit: 'rm', dayUnit: 'rm/day', digits: 3 });
  for (const kind of ['pellets', 'firewood']) {
    assert.equal(isTankMeter({ kind }), true);
    assert.equal(tankUnitLabel(storageUnit(kind)), unitsFor(kind, t).unit);
    assert.equal(supportsUtilityTariff({ kind }), true);
  }
  assert.equal(supportsUtilityTariff({ kind: 'water', sub_of: 1 }), false);
});

test('only LPG requires a capacity and permits a choice of storage unit', () => {
  assert.equal(isTankMeter({ kind: 'gas' }), false);
  assert.equal(isTankMeter({ kind: 'gas', tank_size: 10 }), true);
  assert.equal(storageUnit('gas', 'kg'), 'kg');
  assert.equal(storageUnit('oil', 'kg'), 'l');
  assert.equal(storageUnit('firewood', 'kg'), 'rm');
  assert.equal(storageUnit('pellets', 'l'), 'kg');
});
