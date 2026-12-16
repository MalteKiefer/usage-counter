import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildIntervals } from './derive.js';
import { usageTrend } from './charts.js';
import { buildWaterIntervals, pairWater, possibleWaterScale, selectWaterCorrection } from './water.js';

test('water review caps each batch at 500 and keeps approval tied to the reviewed proposal', () => {
  const proposals = Array.from({ length: 501 }, (_, id) => ({ id }));
  let selected = new Set(proposals.slice(0, 499));
  selected = selectWaterCorrection(selected, proposals[499], true);
  assert.equal(selected.size, 500);
  selected = selectWaterCorrection(selected, proposals[500], true);
  assert.equal(selected.has(proposals[500]), false);
  assert.equal(selected.has({ ...proposals[0], corrected: 42 }), false);
  selected = selectWaterCorrection(selected, proposals[0], false);
  assert.equal(selected.size, 499);
  selected = selectWaterCorrection(selected, proposals[500], true);
  assert.equal(selected.size, 500);
  assert.equal(selected.has(proposals[500]), true);
});

test('garden share needs both meters read at the same times', () => {
  const main = buildIntervals([
    { id: 1, read_at: '2026-05-01T08:00', meter: 100 },
    { id: 2, read_at: '2026-05-11T08:00', meter: 110 },
    { id: 3, read_at: '2026-05-21T08:00', meter: 125 },
  ]);
  const garden = [
    { read_at: '2026-05-01T08:00', meter: 20 },
    { read_at: '2026-05-11T08:00', meter: 26 },
    { read_at: '2026-05-21T08:00', meter: 30 },
  ];
  const [a, b] = pairWater(main, [garden]);
  assert.equal(a.garden, 6);
  assert.equal(a.house, 4);
  assert.equal(b.garden, 4);
  assert.equal(b.house, 11);
  assert.equal(pairWater(main, [garden.slice(0, 2)])[1].garden, null);

  const secondGarden = [
    { read_at: '2026-05-01T08:00', meter: 0 },
    { read_at: '2026-05-11T08:00', meter: 2 },
  ];
  const [shared, incomplete] = pairWater(main, [garden, secondGarden]);
  assert.equal(shared.garden, 8);
  assert.equal(shared.house, 2);
  assert.equal(incomplete.garden, null);
  assert.equal(incomplete.house, null);
});

test('garden use above the main meter cannot produce negative house use', () => {
  const readings = (last) => [
    { read_at: '2026-05-01T08:00', meter: 0 },
    { read_at: '2026-05-02T08:00', meter: last },
  ];
  const main = buildIntervals(readings(3));
  assert.equal(pairWater(main, [readings(4)])[0].house, null);
  assert.equal(pairWater(main, [readings(3 + 1e-11)])[0].house, 0);
});

test('water keeps the quantity of a one-minute interval without extrapolating it to 5000 cubic metres per day', () => {
  const readings = [
    { read_at: '2026-07-14T10:33Z', meter: 719.081 },
    { read_at: '2026-07-14T10:34Z', meter: 722.553 },
    { read_at: '2026-07-14T11:34Z', meter: 723.553 },
  ];
  const intervals = buildWaterIntervals(readings, 'Europe/Berlin');
  assert.equal(intervals[0].perDay, null);
  const points = usageTrend(intervals);
  assert.equal(points[0].total, null);
  assert.equal(points[0].rateSuppressed, true);
  assert.ok(Math.abs(points[0].amount - 3.472) < 1e-10);
  assert.equal(points[1].total, 24);
  assert.ok(Math.abs(buildIntervals(readings)[0].perDay - 4999.68) < 1e-8);
});

test('flags a possible missing decimal without changing the saved reading', () => {
  assert.equal(possibleWaterScale(719081, 716.613), 719.081);
  assert.equal(possibleWaterScale(719.081, 716.613), null);
  assert.equal(possibleWaterScale(719081, 718000), null);
  assert.equal(possibleWaterScale(719081, null), null);
});
