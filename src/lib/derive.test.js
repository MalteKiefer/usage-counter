import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildIntervals, filterRange, measuredIntervals, wallMs, windowStats } from './derive.js';

const readings = [
  { id: 1, read_at: '2026-01-01T08:00', meter: 1000 },
  { id: 2, read_at: '2026-01-03T08:00', meter: 1100 },
  { id: 3, read_at: '2026-02-02T08:00', meter: 1400 },
];

test('intervals hold liters, days and per-day rate', () => {
  const [a, b] = buildIntervals(readings);
  assert.equal(a.liters, 100);
  assert.equal(a.days, 2);
  assert.equal(a.perDay, 50);
  assert.equal(b.days, 30);
});

test('range filter keeps intervals ending inside the window', () => {
  const intervals = buildIntervals(readings);
  const now = new Date('2026-02-05T08:00');
  assert.equal(filterRange(intervals, 7, now).length, 1);
  assert.equal(filterRange(intervals, null, now).length, 2);
});

test('a measured window excludes partial intervals and future readings', () => {
  const intervals = buildIntervals(readings);
  const now = wallMs('2026-02-02T08:00');
  assert.deepEqual(measuredIntervals(intervals, 30, now), intervals.slice(1));
  assert.deepEqual(measuredIntervals(intervals, 29, now), []);
  assert.deepEqual(measuredIntervals(intervals, 60, now - 60_000), intervals.slice(0, 1));
  assert.equal(measuredIntervals(intervals, null, now), intervals);
});

test('window stats sum intervals ending inside the window', () => {
  const intervals = buildIntervals(readings);
  const all = windowStats(intervals, null, new Date('2026-03-01T08:00'));
  assert.equal(all.liters, 400);
  assert.equal(all.perDay, 400 / 32);
  const recent = windowStats(intervals, 7, new Date('2026-02-05T08:00'));
  assert.equal(recent.liters, 300);
  assert.equal(recent.perDay, 10);
  assert.equal(windowStats(intervals, 7, new Date('2030-01-01T08:00')).perDay, null);
});

test('elapsed days use wall-clock time across DST', () => {
  const [iv] = buildIntervals([
    { id: 1, read_at: '2026-03-29T02:30', meter: 100 },
    { id: 2, read_at: '2026-03-29T03:10', meter: 101 },
  ]);
  assert.equal(iv.days, 40 / 1440);
});

test('a range uses the same local time at both ends across DST', () => {
  const previousZone = process.env.TZ;
  process.env.TZ = 'Europe/Berlin';
  try {
    const intervals = buildIntervals([
      { id: 1, read_at: '2026-03-20T08:00', meter: 100 },
      { id: 2, read_at: '2026-03-23T07:30', meter: 110 },
      { id: 3, read_at: '2026-03-23T08:00', meter: 120 },
    ]);
    assert.deepEqual(filterRange(intervals, 7, new Date('2026-03-30T06:00:00Z')).map(({ id }) => id), [3]);
  } finally {
    if (previousZone === undefined) delete process.env.TZ;
    else process.env.TZ = previousZone;
  }
});

test('UTC instants distinguish both occurrences of a repeated hour', () => {
  const readings = [
    { id: 1, read_at: '2026-10-25T00:30Z', meter: 12 },
    { id: 2, read_at: '2026-10-25T01:30Z', meter: 13 },
  ];
  const [interval] = buildIntervals(readings, 'Europe/Berlin');
  assert.equal(interval.days, 1 / 24);
  assert.equal(interval.perDay, 24);
  assert.equal(measuredIntervals([interval], 1, Date.parse('2026-10-25T02:00Z'), 'Europe/Berlin').length, 1);
});

test('offers both instants in a fold and none in a spring gap', async () => {
  const { observationChoices, formatObservation } = await import('./time.js');
  assert.deepEqual(observationChoices('2026-10-25T02:30', 'Europe/Berlin'), [
    '2026-10-25T00:30Z', '2026-10-25T01:30Z',
  ]);
  assert.deepEqual(observationChoices('2026-03-29T02:30', 'Europe/Berlin'), []);
  assert.equal(formatObservation('2026-10-25T01:30Z', 'Europe/Berlin'), '2026-10-25T02:30');
  assert.equal(formatObservation('2026-10-25T02:30', 'America/Toronto'), '2026-10-25T02:30');
});
