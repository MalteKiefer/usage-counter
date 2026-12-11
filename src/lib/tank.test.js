import { test } from 'node:test';
import assert from 'node:assert/strict';
import { forecast, levelHistory, projectTankLevel, tankState, usageSinceRefill } from './tank.js';
import { wallMs } from './derive.js';

const readings = [
  { id: 1, read_at: '2020-01-01T08:00', meter: 1000 },
  { id: 2, read_at: '2020-01-10T08:00', meter: 1300 },
];
const refill = { id: 1, filled_at: '2020-01-05T08:00', meter: 1050, liters: 2500, level_after: null };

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
    { t: refill.filled_at, level: 3000, source: 'refill' },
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
