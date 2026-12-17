import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gardenBreakdown, medium, monthIntervals, stockTimeline } from './house.js';
import { pairWater } from './water.js';

const zone = 'Europe/Berlin';
const start = '2026-03-01T07:30Z';
const end = '2026-04-01T06:30Z';
const period = { from: start, to: end, liters: 12.4 };
const garden = (meter, next) => [{ read_at: start, meter }, { read_at: end, meter: next }];

test('plans distinguish mains gas, an LPG tank and a branch of a water meter', () => {
  assert.equal(medium({ kind: 'gas' }), 'gas');
  assert.equal(medium({ kind: 'gas', tank_size: 1200 }), 'lpg');
  assert.equal(medium({ kind: 'water', sub_of: 2 }), 'garden');
});

test('a calendar month includes the closing reading at the same local time across DST', () => {
  const values = [period, { from: start, to: '2026-04-01T06:31Z' }, { from: '2026-02-28T22:59Z', to: end }];
  assert.deepEqual(monthIntervals(values, '2026-03', zone), [period]);
  assert.deepEqual(monthIntervals([period], '2026-03', 'America/New_York'), [period]);
  assert.deepEqual(monthIntervals([period], '2026-04', zone), []);
});

test('five garden meters subtract only their actual share of the same interval', () => {
  const meters = [1, 2, 3, 4, 5].map((id) => ({ id }));
  const rows = new Map(meters.map(({ id }) => [id, garden(2, 2 + id / 10)]));
  const values = gardenBreakdown([period], meters, rows, zone);
  assert.deepEqual(values.map(({ amount }) => Math.round(amount * 1000)), [100, 200, 300, 400, 500]);
  assert.equal(pairWater([period], [...rows.values()], zone)[0].house, 10.9);
  rows.get(4).pop();
  const missing = gardenBreakdown([period], meters, rows, zone);
  assert.equal(missing[3].amount, null);
  assert.equal(missing[3].missing, Date.parse(end));
  assert.equal(missing[4].amount, 0.5);
  assert.equal(pairWater([period], [...rows.values()], zone)[0].house, null);
});

test('a decrease on one garden meter is never offset by another garden meter', () => {
  assert.equal(pairWater([period], [garden(1, 0), garden(5, 8)], zone)[0].house, null);
});

test('garden totals do not include consumption between disconnected periods', () => {
  const intervals = [period, { from: '2026-05-01T08:30', to: '2026-06-01T08:30' }];
  const rows = [...garden(5, 6), { read_at: intervals[1].from, meter: 12 }, { read_at: intervals[1].to, meter: 14 }];
  assert.equal(gardenBreakdown(intervals, [{ id: 8 }], new Map([[8, rows]]), zone)[0].amount, 3);
});

const stock = {
  levels: [{ t: start, level: 700, delivered: 500, source: 'refill' }],
  state: { asOf: start, level: 700 }, projection: { asOf: end, level: 400 },
  reach: { daysLeft: 40, runsOut: Date.parse(end) + 40 * 86400000 },
};

test('a delivery jumps at a single instant and a closed month has no future projection', () => {
  const { points, position } = stockTimeline(stock, 'stock', zone, false);
  assert.equal(position, 1);
  assert.deepEqual(points.map((p) => p.value), [200, 700]);
  assert.equal(points[0].time, points[1].time);
  const timeline = stockTimeline(stock, 'stock', zone, true);
  assert.equal(timeline.points[timeline.position].value, 400);
  assert.equal(timeline.points.at(-1).time, stock.reach.runsOut);
  assert.equal(timeline.points.at(-1).value, 0);
});

test('an exhausted store is shown as empty and retains its last observed level in history', () => {
  const empty = { ...stock, projection: { asOf: end, level: 0 }, reach: { daysLeft: 0 } };
  const { points, position, hasForecast } = stockTimeline(empty, 'tank', zone, true);
  assert.equal(points[position].value, 0);
  assert.equal(points[1].value, 700);
  assert.equal(hasForecast, false);
  assert.deepEqual(stockTimeline({ ...stock, levels: [] }, 'tank', zone, true).points, []);
});
