import assert from 'node:assert/strict';
import { test } from 'node:test';
import { documentReview, documentUnit, draftValues, reviewModes, tariffAmounts, tariffField } from './documents.js';
import { setFormatPrefs } from './format.js';

const gas = { kind: 'gas', tank_size: null };
const lpg = { kind: 'gas', tank_size: 1200, tank_unit: 'kg' };
const water = { kind: 'water' };
const wood = { kind: 'firewood' };
const stamp = '2026-10-25T01:30Z';

test('document actions follow the meter and document type', () => {
  assert.deepEqual(reviewModes(gas, 'invoice'), ['metadata', 'tariff']);
  assert.deepEqual(reviewModes(lpg, 'invoice'), ['metadata', 'refill']);
  assert.deepEqual(reviewModes(wood, 'invoice'), ['metadata', 'tariff', 'refill']);
  assert.deepEqual(reviewModes(wood, 'refill'), ['metadata', 'refill']);
  assert.deepEqual(reviewModes(wood, 'contract'), ['metadata', 'tariff']);
  assert.deepEqual(reviewModes({ kind: 'oil' }, 'contract'), ['metadata']);
  assert.equal(tariffField(lpg), null);
  assert.equal(tariffField(gas), 'gasTariff');
  assert.equal(tariffField(water), 'utilityTariff');
  assert.equal(tariffField({ kind: 'water', sub_of: 4 }), null);
  assert.deepEqual([lpg, gas, water, wood, { kind: 'pellets' }, { kind: 'power' }, { kind: 'oil' }].map(documentUnit),
    ['kg', 'kWh', 'm³', 'rm', 'kg', 'kWh', 'l']);
});

test('metadata never implies a tariff or delivery, even with extracted amounts and a price', () => {
  const values = {
    provider: '  Stadtwerke  ', total: '62,60', currency: 'CHF', quantity: '170',
    pricePerUnit: '0,31', annualBasePrice: '0', invoiceDate: '2026-05-01', validFrom: '2026-01-01',
  };
  const { review } = documentReview(wood, 'invoice', 'metadata', values, stamp, 'a'.repeat(64));
  assert.deepEqual(review, {
    provider: 'Stadtwerke', total: 62.6, currency: 'CHF', quantity: 170, unit: 'rm',
    invoiceDate: '2026-05-01', ocrRevision: 'a'.repeat(64),
  });
  assert.equal(documentReview(wood, 'invoice', 'tariff', values).error, 'documents.eurOnly');
  assert.equal(documentReview(wood, 'contract', 'metadata', { provider: ' ' }).error, 'documents.metadataRequired');
  assert.deepEqual(documentReview(gas, 'contract', 'metadata', { provider: 'Stadtwerke' }).review, { provider: 'Stadtwerke' });
});

test('reviewing a water bill preserves base fees and treats wastewater separately', () => {
  const existing = { pricePerUnit: 1.99, annualBasePrice: 40.62, wastewaterPricePerM3: 1.21, validFrom: '2026-01-01' };
  const draft = { ...draftValues(existing, tariffAmounts(water)), currency: 'EUR', pricePerUnit: '2,13', quantity: '12,5', total: '79' };
  const { review } = documentReview(water, 'invoice', 'tariff', draft);
  assert.deepEqual(review.tariff, { ...existing, pricePerUnit: 2.13, wastewaterAnnualBasePrice: 0 });
  assert.equal(review.quantity, 12.5);
  assert.equal(review.unit, 'm³');
  assert.equal(review.total, 79);
  assert.equal(review.confirmed, undefined);
});

test('gas tariffs require positive conversion factors and do not accept deliveries', () => {
  const values = { currency: 'EUR', validFrom: '2026-01-01', pricePerKwh: '0.123', annualBasePrice: '89.99',
    calorificValue: '11,02', conditionNumber: '0,986' };
  const { review } = documentReview(gas, 'contract', 'tariff', values);
  assert.deepEqual(review.tariff, { validFrom: '2026-01-01', pricePerKwh: 0.123, annualBasePrice: 89.99,
    calorificValue: 11.02, conditionNumber: 0.986 });
  assert.equal(documentReview(gas, 'contract', 'tariff', { ...values, conditionNumber: '0' }).error, 'form.invalidNumber');
  assert.equal(documentReview(gas, 'invoice', 'refill', values, stamp).error, 'err.document.invalid');
  assert.equal(documentReview(lpg, 'invoice', 'tariff', values).error, 'err.document.invalid');
});

test('a confirmed delivery has one quantity, currency, amount and unambiguous date', () => {
  const values = { quantity: '1000', total: '1510,22', currency: 'EUR', meter: '1410,2', levelAfter: '1170', note: 'Nord' };
  assert.equal(documentReview(lpg, 'invoice', 'refill', values, '').error, 'form.chooseTime');
  assert.equal(documentReview(wood, 'contract', 'refill', values, stamp).error, 'err.document.invalid');
  assert.equal(documentReview(wood, 'refill', 'refill', { ...values, levelAfter: '1' }, stamp).error, 'err.refill.belowDelivery');
  assert.deepEqual(documentReview(lpg, 'invoice', 'refill', values, stamp).review, {
    unit: 'kg', refill: { liters: 1000, total_eur: 1510.22, currency: 'EUR', filled_at: stamp, meter: 1410.2, level_after: 1170, note: 'Nord' },
  });
});

test('invalid, zero or locale ambiguous quantities do not reach the API', () => {
  for (const [locale, ambiguous] of [['de-DE', '1.234'], ['en-US', '1,234']]) {
    setFormatPrefs({ locale, dates: 'dmy', currency: 'EUR' });
    for (const quantity of [ambiguous, '0', '-12', 'NaN']) {
      const result = documentReview(wood, 'invoice', 'metadata', { quantity, provider: 'Utility' });
      assert.equal(result.error, 'form.invalidNumber');
      assert.equal(result.review, undefined);
    }
  }
});
