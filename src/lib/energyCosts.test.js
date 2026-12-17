import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildIntervals } from './derive.js';
import { availableOilLitres, estimateGasCost, estimateOilCost, estimateUtilityCost, lastOilPrice, priceDate } from './energyCosts.js';

const tariff = { calorificValue: 11, conditionNumber: 0.95, pricePerKwh: 0.1, annualBasePrice: 120, validFrom: '2024-01-01' };
const timeZone = 'Europe/Berlin';
const readings = (pairs) => buildIntervals(pairs.map(([read_at, meter], id) => ({ read_at, meter, id })), timeZone);

test('suggested free volume preserves exact tenths and floors finer measurements', () => {
  assert.equal(availableOilLitres(3000, 2048.3), 951.7);
  assert.equal(availableOilLitres(3000.1, 2048.3), 951.8);
  assert.equal(availableOilLitres(3000, 2048.3001), 951.6);
  assert.equal(availableOilLitres(3000, 3000), null);
  for (let tenths = 0; tenths < 30000; tenths++) {
    assert.equal(availableOilLitres(3000, tenths / 10), (30000 - tenths) / 10);
  }
});

test('estimate an oil refill for its desired volume and accept a tank-based suggestion', () => {
  assert.equal(availableOilLitres(2500, 1126.326), 1373.6);
  assert.equal(availableOilLitres(2500, 2500), null);
  assert.equal(availableOilLitres(2500, null), null);
  assert.equal(estimateOilCost(1500, 1.5), 2250);
  assert.equal(estimateOilCost(0, 1.5), null);
  assert.equal(estimateOilCost(1500, null), null);
});

test('a historical oil price uses one paid delivery, its date and its own currency', () => {
  const old = { total_eur: 100, liters: 100, filled_at: '2026-01-10T12:00' };
  const paid = { total_eur: 123.45, currency: 'CHF', liters: 100, filled_at: '2026-02-10T12:00' };
  const unpriced = { total_eur: null, liters: 200, filled_at: '2026-03-10T12:00' };
  assert.deepEqual(lastOilPrice([old, paid, unpriced]), { price: 1.2345, currency: 'CHF', date: paid.filled_at });
  assert.deepEqual(lastOilPrice([old]), { price: 1, currency: 'EUR', date: old.filled_at });
  assert.equal(lastOilPrice([unpriced, { ...paid, liters: 0 }, { ...old, total_eur: 0 }]), null);
  assert.equal(lastOilPrice([]), null);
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

const waterTariff = {
  pricePerUnit: 2, annualBasePrice: 120, validFrom: '2024-01-01',
  wastewaterPricePerM3: 3, wastewaterAnnualBasePrice: 24,
};

test('charge the full drinking water volume and deduct only paired garden use from wastewater', () => {
  const [period] = readings([['2024-01-01T00:00', 0], ['2025-01-01T00:00', 100]]);
  const estimate = estimateUtilityCost([{ ...period, house: 70, garden: 30 }], waterTariff, timeZone, true);
  assert.equal(estimate.supply, 200);
  assert.equal(estimate.baseCost, 120);
  assert.equal(estimate.wastewaterVolume, 70);
  assert.equal(estimate.wastewater, 210);
  assert.equal(estimate.wastewaterBase, 24);
  assert.equal(estimate.cost, 554);
  assert.equal(estimateUtilityCost([period], waterTariff, timeZone, false).cost, 644);
});

test('report a partial estimate if a garden reading pair is missing', () => {
  const intervals = readings([['2024-01-01T00:00', 0], ['2025-01-01T00:00', 100]]);
  const estimate = estimateUtilityCost(intervals, waterTariff, timeZone, true);
  assert.equal(estimate.wastewaterIncomplete, true);
  assert.equal(estimate.wastewater, null);
  assert.equal(estimate.cost, 344);
  const waived = estimateUtilityCost(intervals, { ...waterTariff, wastewaterPricePerM3: 0 }, timeZone, true);
  assert.equal(waived.wastewaterIncomplete, false);
});

test('price metered supply only for complete intervals from the effective date', () => {
  const intervals = readings([['2023-12-27T00:00', 0], ['2024-01-01T00:00', 40], ['2025-01-01T00:00', 140]]);
  const estimate = estimateUtilityCost(intervals, { pricePerUnit: 0.3, annualBasePrice: 120, validFrom: '2024-01-01' }, timeZone, false);
  assert.equal(estimate.cost, 150);
  assert.equal(estimate.volume, 100);
  assert.equal(estimate.partial, true);
});

test('fees reduce generation value and export income but increase import and heat pump costs', () => {
  const rows = readings([['2024-01-01T00:00', 0], ['2025-01-01T00:00', 1000]]);
  const rates = { pricePerUnit: 0.08, annualBasePrice: 12, validFrom: '2024-01-01' };
  for (const kind of ['feedin', 'pv', 'heat_output', 'solarthermal']) {
    const quote = estimateUtilityCost(rows, rates, timeZone, false, kind);
    assert.equal(quote.baseCost, -12);
    assert.equal(quote.cost, 68);
    assert.equal(estimateUtilityCost(rows, { ...rates, pricePerUnit: 0 }, timeZone, false, kind).cost, -12);
  }
  for (const kind of ['power', 'heatpump']) {
    assert.equal(estimateUtilityCost(rows, rates, timeZone, false, kind).cost, 92);
  }
});
