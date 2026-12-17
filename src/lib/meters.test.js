import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  companionRegisters, convertTank, DEFAULT_LPG_DENSITY, flowLabel, isTankMeter, KWH_KINDS, METER_KINDS, SERIAL_KINDS,
  storageUnit, supportsUtilityTariff,
} from './meters.js';
import { DICTIONARIES } from '../i18n.js';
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

test('generation, grid and heat registers use kWh and support serial numbers, translations and tariffs', () => {
  const columns = { power: 'import', pv: 'yield', feedin: 'export', heatpump: 'usage', heat_output: 'yield', solarthermal: 'yield' };
  assert.deepEqual(new Set(KWH_KINDS), new Set(Object.keys(columns)));
  for (const [kind, flow] of Object.entries(columns)) {
    assert.equal(METER_KINDS.includes(kind), true);
    assert.equal(SERIAL_KINDS.includes(kind), true);
    assert.equal(isTankMeter({ kind }), false);
    assert.equal(supportsUtilityTariff({ kind }), true);
    assert.deepEqual(unitsFor(kind, () => 'day'), { unit: 'kWh', dayUnit: 'kWh/day', digits: 1 });
    assert.equal(flowLabel(kind), 'col.' + flow);
    for (const text of Object.values(DICTIONARIES)) {
      for (const key of [`kind.${kind}`, `meter.register.${kind}`, `house.${kind}`, flowLabel(kind)]) assert.ok(text[key], key);
    }
  }
  assert.equal(flowLabel('water'), 'col.usage');
});

test('one observation can include the other energy registers of the same property', () => {
  const meters = ['pv', 'heatpump', 'heat_output', 'water', 'gas', 'feedin', 'pv'].map((kind, id) => ({
    kind, id, object_id: id === 6 ? 2 : 1,
  }));
  assert.deepEqual(companionRegisters(meters[0], meters).map((m) => m.id), [1, 2, 5]);
  assert.deepEqual(companionRegisters(meters[3], meters), []);
  assert.deepEqual(companionRegisters(meters[6], meters), []);
});
