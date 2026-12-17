import { test } from 'node:test';
import assert from 'node:assert/strict';
import { forecast, levelHistory, projectTankLevel, tankState, usageSinceRefill, woodLevels, woodUsage } from './tank.js';
import { wallMs } from './derive.js';

const readings = [
  { id: 1, read_at: '2020-01-01T08:00', meter: 1000 },
  { id: 2, read_at: '2020-01-10T08:00', meter: 1300 },
];
const refill = { id: 1, filled_at: '2020-01-05T08:00', meter: 1050, liters: 2500, level_after: null };

test('pellets add deliveries and subtract actual counter differences only once, then project from the latest point', () => {
  const usage = woodUsage([{ ...readings[0], tank_level: 500 }, readings[1]], [refill], []);
  assert.equal(usage.derived, false);
  assert.equal(usage.intervals.length, 2);
  const levels = woodLevels(usage, 10);
  assert.deepEqual(levels.map((point) => point.level), [500, 2950, 2700]);
  assert.equal(levels[1].delivered, 2500);
  const state = { asOf: levels.at(-1).t, level: levels.at(-1).level };
  assert.equal(projectTankLevel(state, 10, wallMs('2020-01-11T08:00')).level, 2690);
  assert.equal(forecast(state, 10, wallMs('2020-01-11T08:00')).daysLeft, 269);
});

test('a later unmetered pellet delivery advances only the period without counter readings', () => {
  const usage = woodUsage([{ ...readings[0], tank_level: 500 }, readings[1]],
    [{ filled_at: '2020-01-12T08:00', liters: 400 }], []);
  assert.deepEqual(woodLevels(usage, 10).map((point) => point.level), [500, 200, 580]);
});

test('a late delivery cannot make interpolated use disappear when the counter is eventually read', () => {
  const usage = woodUsage([{ ...readings[0], tank_level: 100 }, readings[1]],
    [{ filled_at: '2020-01-08T08:00', liters: 250 }], []);
  assert.deepEqual(woodLevels(usage).map((point) => point.level), [100, 250, 50]);
});

test('firewood estimates without counters include deliveries and preserve fractional stacked cubic metres', () => {
  const usage = woodUsage([], [{ filled_at: '2020-01-05T08:00', liters: 2.125 }], [
    { read_at: '2020-01-01T08:00', level: 4.5 },
    { read_at: '2020-01-11T08:00', level: 6.125 },
  ]);
  assert.equal(usage.derived, true);
  assert.equal(usage.intervals[0].liters, 0.5);
  assert.equal(usage.intervals[0].perDay, 0.05);
  assert.deepEqual(woodLevels(usage, 0.05).map((point) => point.level), [4.5, 6.425, 6.125]);
});

test('wood stocktakes include deliveries at the same instant, even with mixed timestamp formats', () => {
  const usage = woodUsage([], [
    { filled_at: '2020-01-02T07:00Z', liters: 2 },
    { filled_at: '2020-01-02T08:00', liters: 1 },
  ], [{ read_at: '2020-01-01T08:00', level: 5 }, { read_at: '2020-01-02T08:00', level: 7.5 }], 'Europe/Berlin');
  assert.equal(usage.intervals[0].liters, 0.5);
  assert.deepEqual(woodLevels(usage).at(-1), {
    t: '2020-01-02T07:00Z', level: 7.5, source: 'measured', delivered: 3,
  });
});

test('first delivery without a starting balance assumes an empty store and never assumes a full tank', () => {
  const usage = woodUsage([], [{ filled_at: '2020-01-01T08:00', liters: 500 }],
    [{ read_at: '2020-01-11T08:00', level: 400 }]);
  assert.equal(usage.intervals[0].perDay, 10);
  assert.equal(woodLevels(usage)[0].source, 'estimated');
  assert.equal(woodLevels(usage)[0].level, 500);
});

test('a stocktake between counter readings supersedes earlier estimates and later deliveries remain additive', () => {
  const usage = woodUsage(readings, [{ filled_at: '2020-01-08T08:00', liters: 100 }],
    [{ read_at: '2020-01-07T08:00', level: 700 }]);
  assert.equal(woodLevels(usage).at(-1).level, 700);
});

test('new stock measurements replace inventory exactly even on multiple same-minute deliveries', () => {
  const usage = woodUsage([], [
    { ...refill, level_after: 3000 }, { ...refill, liters: 200 },
    { filled_at: '2020-01-09T08:00', liters: 500, level_after: 3600 },
  ], []);
  assert.deepEqual(woodLevels(usage).map((point) => point.level), [3200, 3600]);
  assert.equal(usage.intervals[0].liters, 100);
});

test('stock-only usage is unavailable on an unexplained increase, and counters alone cannot imply opening stock', () => {
  const usage = woodUsage([], [], [
    { read_at: '2020-01-01T08:00', level: 200 },
    { read_at: '2020-01-02T08:00', level: 300 },
  ]);
  assert.deepEqual(usage.intervals, []);
  assert.equal(woodLevels(usage).at(-1).level, 300);
  assert.deepEqual(woodLevels(woodUsage(readings, [], [])), []);
  const depleted = woodUsage([{ ...readings[0], tank_level: 200 }, readings[1]], [], []);
  assert.equal(woodLevels(depleted).at(-1).level, 0);
});

test('level is tank size minus meter use since the refill', () => {
  assert.deepEqual(tankState(readings, [refill], 3000), { level: 2750, asOf: '2020-01-10T08:00', source: 'estimated' });
});

test('refill after the last reading starts from its level', () => {
  const late = { ...refill, id: 2, filled_at: '2020-01-12T08:00', level_after: 2800 };
  assert.deepEqual(tankState(readings, [late], 3000), { level: 2800, asOf: '2020-01-12T08:00', source: 'refill' });
});

test('an unanchored refill keeps its known level, but does not subtract the counter', () => {
  assert.equal(tankState(readings, [refill], null), null);
  assert.deepEqual(tankState(readings, [{ ...refill, meter: undefined }], 3000), {
    level: 3000, asOf: refill.filled_at, source: 'refill',
  });
});

test('same-minute reading serves as refill meter', () => {
  const sameMinute = [readings[0], { id: 3, read_at: '2020-01-05T08:00', meter: 1050 }, readings[1]];
  assert.equal(tankState(sameMinute, [{ ...refill, meter: undefined }], 3000).level, 2750);
});

test('gauge reading replaces the estimate as anchor', () => {
  const measured = [readings[0], { ...readings[1], tank_level: 2000 }];
  assert.equal(tankState(measured, [refill], 3000).level, 2000);
  const later = [...measured, { id: 3, read_at: '2020-01-12T08:00', meter: 1400, tank_level: null }];
  assert.equal(tankState(later, [refill], 3000).level, 1900);
});

test('standalone gauge interpolates its counter only when bracketed by actual readings', () => {
  const tankLevels = [{ id: 1, read_at: '2020-01-07T08:00', level: 1500 }];
  assert.equal(tankState(readings, [refill], 3000, tankLevels).level, 1400);
  assert.deepEqual(tankState([readings[1]], [], 3000, tankLevels), {
    level: 1500, asOf: tankLevels[0].read_at, source: 'measured',
  });
  assert.equal(levelHistory(readings, [refill], 3000, tankLevels).at(-1).level, 1400);
});

test('standalone gauge with a same-minute reading anchors', () => {
  const tankLevels = [{ id: 1, read_at: '2020-01-10T08:00', level: 2000 }];
  assert.equal(tankState(readings, [refill], 3000, tankLevels).level, 2000);
});

test('usage since refill counts meter use and days', () => {
  assert.deepEqual(usageSinceRefill(readings, [refill]), { liters: 250, days: 5, perDay: 50 });
});

test('forecast divides level by daily rate from the reference time', () => {
  const state = { level: 2700, asOf: '2020-01-10T08:00' };
  assert.equal(forecast(state, 100, wallMs('2020-01-10T08:00')).daysLeft, 27);
  assert.equal(forecast(state, 0), null);
});

test('level history gives an estimate per reading and marks refills', () => {
  const points = levelHistory(readings, [refill], 3000);
  assert.deepEqual(points.map((p) => [p.t, p.level]), [
    ['2020-01-01T08:00', null],
    ['2020-01-05T08:00', 3000],
    ['2020-01-10T08:00', 2750],
  ]);
});

test('an observation establishes tank state without a refill or a reading', () => {
  const observed = { read_at: '2020-01-03T08:00', level: 2000 };
  assert.deepEqual(tankState([], [], 3000, [observed]), { level: 2000, asOf: observed.read_at, source: 'measured' });
  assert.deepEqual(tankState([], [refill], 3000), { level: 3000, asOf: refill.filled_at, source: 'refill' });
});

test('a gauge with a counter can establish an estimate before the first refill', () => {
  const measured = [{ ...readings[0], tank_level: 2000 }, readings[1]];
  assert.equal(tankState(measured, [], 3000).level, 1700);
  assert.deepEqual(levelHistory(measured, [], 3000), [
    { t: readings[0].read_at, level: 2000, source: 'measured' },
    { t: readings[1].read_at, level: 1700, source: 'estimated' },
  ]);
});

test('gas counters do not reduce the observed LPG tank level', () => {
  const gauge = { read_at: '2020-01-08T08:00', level: 2200 };
  assert.deepEqual(tankState(readings, [refill], 3000, [gauge], false), { level: 2200, asOf: gauge.read_at, source: 'measured' });
  assert.deepEqual(levelHistory(readings, [refill], 3000, [gauge], false), [
    { t: refill.filled_at, level: 3000, source: 'refill', delivered: 2500 },
    { t: gauge.read_at, level: 2200, source: 'measured' },
  ]);
});


test('a 1250 L measurement advances at 6.4 L per day while the oil counter has no newer reading', () => {
  const gauge = { read_at: '2020-01-02T08:00', level: 1250 };
  const state = tankState(readings.slice(0, 1), [], 3000, [gauge]);
  const now = wallMs('2020-01-07T08:00');
  assert.deepEqual(projectTankLevel(state, 6.4, now), { level: 1218, asOf: '2020-01-07T08:00' });
  assert.equal(state.level, 1250);
});

test('projected level subtracts time only after the latest counter and never becomes negative', () => {
  const gauge = { read_at: '2020-01-02T08:00', level: 1250 };
  const samples = [
    { read_at: '2020-01-01T08:00', meter: 100 },
    { read_at: '2020-01-03T08:00', meter: 112 },
  ];
  const state = tankState(samples, [], 3000, [gauge]);
  assert.deepEqual(state, { level: 1244, asOf: '2020-01-03T08:00', source: 'estimated' });
  const result = projectTankLevel(state, 6.4, wallMs('2020-01-04T08:00'));
  assert.ok(Math.abs(result.level - 1237.6) < 1e-10);
  assert.equal(projectTankLevel(state, 600, wallMs('2020-01-06T08:00')).level, 0);
});

test('sparse rates, earlier dates and incompatible gas counter units cannot drive a level estimate', () => {
  const observed = { level: 1250, asOf: '2020-01-02T08:00', source: 'measured' };
  const later = wallMs('2020-01-04T08:00');
  for (const invalid of [0, -1, null, NaN, Infinity]) assert.equal(projectTankLevel(observed, invalid, later), null);
  assert.equal(projectTankLevel(observed, 6.4, wallMs(observed.asOf)), null);
  assert.equal(projectTankLevel(observed, 6.4, wallMs('2020-01-01T08:00')), null);
  assert.equal(projectTankLevel(observed, 6.4, later, undefined, false), null);
});
