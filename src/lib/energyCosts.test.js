import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildIntervals } from './derive.js';
import { availableOilLitres, estimateGasCost, estimateOilCost, priceDate } from './energyCosts.js';

const tariff = { calorificValue: 11, conditionNumber: 0.95, pricePerKwh: 0.1, annualBasePrice: 120, validFrom: '2024-01-01' };
const timeZone = 'Europe/Berlin';
const readings = (pairs) => buildIntervals(pairs.map(([read_at, meter], id) => ({ read_at, meter, id })), timeZone);

test('estimate an oil refill for its desired volume and accept a tank-based suggestion', () => {
  assert.equal(availableOilLitres(2500, 1126.326), 1373.6);
  assert.equal(availableOilLitres(2500, 2500), null);
  assert.equal(availableOilLitres(2500, null), null);
  assert.equal(estimateOilCost(1500, 1.5), 2250);
  assert.equal(estimateOilCost(0, 1.5), null);
  assert.equal(estimateOilCost(1500, null), null);
});

test('apply a full annual gas base charge over every day of a leap year', () => {
  const intervals = readings([['2024-01-01T00:00', 0], ['2025-01-01T00:00', 1000]]);
  const estimate = estimateGasCost(intervals, tariff, timeZone);
  assert.equal(estimate.kWh, 10450);
  assert.equal(estimate.baseCost, 120);
  assert.equal(estimate.cost, 1165);
  assert.equal(estimate.partial, false);
});

test('use the applicable local calendar year on both sides of New Year', () => {
  const intervals = readings([['2024-12-31T23:00', 0], ['2025-01-01T01:00', 0]]);
  const estimate = estimateGasCost(intervals, tariff, timeZone);
  assert.ok(Math.abs(estimate.baseCost - 120 * ((1 / (366 * 24)) + (1 / (365 * 24)))) < 1e-10);
});

test('exclude intervals beginning before the tariff in the property time zone', () => {
  const intervals = readings([
    ['2023-12-31T20:00Z', 0], ['2023-12-31T22:00Z', 300],
    ['2023-12-31T23:00Z', 700], ['2024-01-02T03:00Z', 800],
  ]);
  assert.equal(estimateGasCost(intervals.slice(0, 2), tariff, timeZone), null);
  const estimate = estimateGasCost(intervals, tariff, timeZone);
  assert.equal(estimate.kWh, 1045);
  assert.equal(estimate.from, '2023-12-31T23:00Z');
  assert.equal(estimate.partial, true);
});

test('reject a decreasing gas meter and invalid reference dates', () => {
  const intervals = readings([['2024-01-01T00:00', 10], ['2024-01-02T00:00', 1]]);
  assert.equal(estimateGasCost(intervals, tariff, timeZone), null);
  assert.equal(priceDate('2026-02-29'), null);
  assert.equal(priceDate('2026-S2'), null);
  assert.equal(priceDate('2024-02-29'), Date.UTC(2024, 1, 29));
});
