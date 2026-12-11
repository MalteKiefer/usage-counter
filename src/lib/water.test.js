import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildIntervals } from './derive.js';
import { pairWater } from './water.js';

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
