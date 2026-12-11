import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tankTrend, trendTicks, usageTrend } from './charts.js';
import { buildIntervals, DAY_MS } from './derive.js';

test('daily usage retains uneven measurement spacing and exact interval endpoints', () => {
  const reading = (id, day, meter) => ({ id, read_at: `2026-03-${day}T08:00`, meter });
  const intervals = buildIntervals([
    reading(1, '01', 10),
    reading(2, '02', 16),
    reading(3, '04', 22),
    reading(4, '14', 42),
  ]);
  const points = usageTrend(intervals);
  assert.deepEqual(points.map(({ total }) => total), [6, 3, 2]);
  assert.deepEqual(points.map(({ days, amount }) => [days, amount]), [[1, 6], [2, 6], [10, 20]]);
  assert.equal(points[1].time - points[0].time, 2 * DAY_MS);
  assert.equal(points[2].time - points[1].time, 10 * DAY_MS);
  assert.deepEqual([points[0].from, points[0].to], ['2026-03-01T08:00', '2026-03-02T08:00']);
  assert.deepEqual(trendTicks(points), points.map(({ time }) => time));
});

test('split trend distinguishes unknown, zero and negative derived rates', () => {
  const points = usageTrend([
    { days: 2, liters: 8, house: null, garden: null },
    { days: 2, liters: 8, house: 8, garden: 0 },
    { days: 2, liters: 8, house: -4, garden: 12 },
  ]);
  assert.deepEqual(points.map(({ house, garden }) => [house, garden]), [[null, null], [4, 0], [-2, 6]]);
});

test('tank trend retains gaps and picks the last observation when a minute repeats', () => {
  const points = tankTrend([
    { t: '2026-03-01T08:00', level: null },
    { t: '2026-03-02T08:00', level: 50, source: 'refill' },
    { t: '2026-03-02T08:00', level: 47, source: 'measured' },
    { t: '2026-03-14T08:00', level: 42, source: 'estimated' },
  ]);
  assert.deepEqual(points.map(({ level }) => level), [null, 47, 42]);
  assert.deepEqual(points.map(({ source }) => source), [undefined, 'measured', 'estimated']);
  assert.equal(points[2].time - points[1].time, 12 * DAY_MS);
});
