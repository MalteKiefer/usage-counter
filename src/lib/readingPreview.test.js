import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readingPreview } from './readingPreview.js';

const readings = [
  { read_at: '2026-11-30T09:00Z', meter: 821.15 },
  { read_at: '2026-12-17T09:00Z', meter: 825.65 },
];

test('water preview uses the previous reading for a backdated entry and preserves litre precision', () => {
  const preview = readingPreview(readings, 821.157, '2026-12-01T10:00', 'Europe/Berlin');
  assert.equal(preview.previous, readings[0]);
  assert.ok(Math.abs(preview.amount * 1000 - 7) < 1e-8);
  assert.equal(preview.days, 1);
  assert.equal(readingPreview(readings, 830.15, '2026-12-20T09:00Z').amount, 4.5);
});

test('water preview explains duplicate and out of sequence readings without displaying invented usage', () => {
  const preview = (value, date = '2026-12-01T10:00') => readingPreview(readings, value, date, 'Europe/Berlin');
  assert.deepEqual(preview(820, '2026-11-01T10:00'), {});
  assert.equal(preview(825.65, '2026-12-17T10:00').invalid, 'form.invalidDup');
  assert.equal(preview(819).invalid, 'form.invalidLow');
  assert.equal(preview(826).invalid, 'form.invalidHigh');
  assert.equal(preview(821.15).amount, 0);
  assert.deepEqual(preview(NaN), { previous: readings[0] });
  assert.deepEqual(preview(822, ''), {});
});
