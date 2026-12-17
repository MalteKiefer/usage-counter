import { test } from 'node:test';
import assert from 'node:assert/strict';
import { balance, balanceMeters, energySeries, summarizeEnergy } from './energyFlow.js';

const registers = ['power', 'pv', 'feedin', 'heatpump', 'heat_output', 'solarthermal'].map((kind, id) => ({
  kind, id, utilityTariff: { validFrom: '2025-01-01', pricePerUnit: id === 2 ? 0.08 : 0.32, annualBasePrice: 0 },
}));
const start = '2026-03-01T07:30Z';
const end = '2026-04-01T06:30Z';
const readings = (amount) => [{ read_at: start, meter: 12 }, { read_at: end, meter: 12 + amount }];
const zone = 'Europe/Berlin';
const data = () => new Map([382,312,74,360,1260,140].map((value, i) => [i, readings(value)]));
const series = (rows, meters = registers) => energySeries(meters, rows, {month: '2026-03'}, 0, zone);

test('combined electrical and heat balance accounts for generation and export once', () => {
  const rows = data();
  rows.get(0).splice(1, 0, { read_at: '2026-03-02T07:30Z', meter: 20 });
  const result = summarizeEnergy(series(rows), registers, zone);
  assert.equal(result.days, 31 - 1/24);
  assert.equal(result.self, 238);
  assert.equal(result.total, 620);
  assert.equal(result.efficiency, 3.5);
  assert.equal(result.heat, 1400);
  assert.equal(result.autonomy, 238 / 620 * 100);
  assert.equal(result.ownShare, 238 / 312 * 100);
  assert.equal(result.cost.toFixed(2), '116.32');
});

test('missing, zero and inconsistent registers never invent a matching value', () => {
  assert.equal(balance({ power: 50, pv: 30 }).total, null);
  assert.equal(balance({ power: 50, pv: 30, feedin: 0 }).total, 80);
  assert.equal(balance({ heatpump: 0, heat_output: 20 }).efficiency, null);
  const rows = data();
  rows.get(4)[1].read_at = '2026-04-01T06:31Z';
  assert.deepEqual(series(rows), []);
  assert.equal(series(rows, balanceMeters(registers, 'electricity')).length, 1);
  const bad = data();
  bad.set(2, readings(350));
  const result = summarizeEnergy(series(bad), registers, zone);
  assert.equal(result.total, null);
  assert.equal(result.invalidSplit, true);
});

test('several meters of one type sum across the same range and require complete tariffs', () => {
  const meters = [...registers, { kind: 'power', id: 8 }];
  const rows = data();
  rows.set(8, readings(40));
  const summary = summarizeEnergy(series(rows, meters), meters, zone);
  assert.equal(summary.total, 660);
  assert.equal(summary.cost, null);
  assert.deepEqual(summarizeEnergy([], meters, zone), {});
});

test('the heat view only uses the two pump registers and the solar collector', () => {
  const sources = balanceMeters(registers, 'heat');
  assert.deepEqual(sources.map((m) => m.kind), ['heatpump', 'heat_output', 'solarthermal']);
  const rows = data();
  rows.delete(0);
  assert.deepEqual(series(rows), []);
  const heat = summarizeEnergy(series(rows, sources), sources, zone);
  assert.equal(heat.heat, 1400);
  assert.equal(heat.pumpCost, 115.2);
  assert.equal(heat.cost, null);
  const solar = sources.slice(-1);
  const collector = summarizeEnergy(series(rows, solar), solar, zone);
  assert.equal(collector.heat, 140);
  assert.equal(collector.efficiency, null);
  assert.equal(collector.pumpCost, null);
  assert.equal(collector.thermalValue.toFixed(2), '44.80');
});

test('one invalid shared interval is not cancelled out by a later surplus', () => {
  const rows = data();
  for (const [id, readings] of rows) {
    readings.splice(1, 0, { read_at: '2026-03-16T07:30Z', meter: id === 1 ? 14 : 16 });
  }
  const intervals = series(rows);
  const result = summarizeEnergy(intervals, registers, zone);
  assert.equal(result.invalidSplit, true);
  assert.equal(result.self, null);
  assert.equal(result.total, null);
  assert.equal(result.ownShare, null);
  assert.equal(result.autonomy, null);
  assert.equal(result.heat, 1400);
  assert.equal(summarizeEnergy(intervals.slice(1), registers, zone).self, 240);
});

test('export must have a tariff covering the whole period to report net cost', () => {
  const meters = structuredClone(registers);
  meters[2].utilityTariff.validFrom = '2026-03-16';
  const rows = data();
  for (const readings of rows.values()) {
    readings.splice(1, 0, { read_at: '2026-03-16T07:30Z', meter: 16 });
  }
  const intervals = series(rows, meters);
  const result = summarizeEnergy(intervals, meters, zone);
  assert.equal(result.gridCost.toFixed(2), '122.24');
  assert.equal(result.cost, null);
  assert.equal(result.credit, null);
  assert.equal(summarizeEnergy(intervals.slice(1), meters, zone).credit.toFixed(2), '5.60');
});

test('autumn repeated hour is two distinct observations, including when a day filter is used', () => {
  const rows = new Map([[0, [
    { read_at: '2026-10-25T00:30Z', meter: 1 },
    { read_at: '2026-10-25T01:30Z', meter: 2 },
  ]]]);
  const now = Date.parse('2026-10-25T02:00Z');
  const intervals = energySeries([registers[0]], rows, { days: 30 }, now, zone);
  assert.equal(intervals[0].days, 1 / 24);
  assert.equal(summarizeEnergy(intervals, [registers[0]], zone).total, 1);
  assert.equal(energySeries([registers[0]], rows, { days: 30 }, now - 3600000, zone).length, 0);
});

test('a single generation meter reports a reference value without inventing a household bill', () => {
  for (const [kind, field, expected] of [['pv', 'pvValue', '99.84'], ['heat_output', 'pumpHeatValue', '403.20']]) {
    const meters = registers.filter((m) => m.kind === kind);
    const result = summarizeEnergy(series(data(), meters), meters, zone);
    assert.equal(result[field].toFixed(2), expected);
    assert.equal(result.cost, null);
    assert.equal(result.total, null);
    assert.equal(result.efficiency, null);
  }
});
