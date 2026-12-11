import { DAY_MS, elapsedDays, localWallMs, wallMs } from './derive.js';

// A refill without level_after leaves the tank full.
const startLevel = (refill, tankSize) => refill.level_after ?? tankSize;

// Meter value taken in exactly this minute, or null.
const meterAt = (readings, readAt) => readings.find((r) => r.read_at === readAt)?.meter ?? null;

// Meter value at a refill: typed in with the refill, else the reading taken in the same minute.
const refillMeter = (readings, refill) => refill.meter ?? meterAt(readings, refill.filled_at);

// Gauge observations: gauge readings and standalone entries. Entries without a same-minute reading keep meter null.
export function gaugePoints(readings, tankLevels = []) {
  const meterByTime = new Map(readings.map((r) => [r.read_at, r.meter]));
  const fromReadings = readings
    .filter((r) => r.tank_level != null)
    .map((r) => ({ t: r.read_at, level: r.tank_level, meter: r.meter }));
  const fromEntries = tankLevels.map((g) => ({ t: g.read_at, level: g.level, meter: meterByTime.get(g.read_at) ?? null }));
  return [...fromReadings, ...fromEntries].sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
}

function estimate(reading, anchor) {
  if (anchor?.level == null || anchor.meter == null) return null;
  return Math.max(0, anchor.level - Math.max(0, reading.meter - anchor.meter));
}

// Estimated level at the last observation, counted from the latest refill or gauge.
export function tankState(readings, refills, tankSize, tankLevels = [], useCounter = true) {
  const refill = refills.at(-1);
  const last = readings.at(-1);
  const gauges = gaugePoints(readings, tankLevels);
  const newest = gauges.at(-1);
  const gaugeAfterRefill = newest && (!refill || newest.t >= refill.filled_at);
  if (gaugeAfterRefill && (!useCounter || !last || newest.t >= last.read_at)) {
    return { level: newest.level, asOf: newest.t };
  }
  if (refill && (!useCounter || !last || refill.filled_at > last.read_at)) {
    const start = startLevel(refill, tankSize);
    return start == null ? null : { level: start, asOf: refill.filled_at };
  }
  if (!last) return null;
  const measured = gauges.findLast((g) => g.meter != null && (!refill || g.t >= refill.filled_at));
  const anchor = measured ?? (refill && { level: startLevel(refill, tankSize), meter: refillMeter(readings, refill) });
  const level = estimate(last, anchor);
  if (level != null) return { level, asOf: last.read_at };
  return gaugeAfterRefill ? { level: newest.level, asOf: newest.t } : null;
}

// Level at every reading, gauge observation and refill, sorted by time.
export function levelHistory(readings, refills, tankSize, tankLevels = [], useCounter = true) {
  const gauges = gaugePoints(readings, tankLevels);
  const points = refills.map((f) => ({ t: f.filled_at, level: startLevel(f, tankSize) }));
  points.push(...gauges.map((g) => ({ t: g.t, level: g.level })));
  if (useCounter) {
    const meterByTime = new Map(readings.map((r) => [r.read_at, r.meter]));
    let refillIndex = 0;
    let gaugeIndex = 0;
    let anchor = null;
    for (const reading of readings) {
      while (refillIndex < refills.length && refills[refillIndex].filled_at <= reading.read_at) {
        const refill = refills[refillIndex++];
        anchor = { t: refill.filled_at, level: startLevel(refill, tankSize), meter: refill.meter ?? meterByTime.get(refill.filled_at) };
      }
      while (gaugeIndex < gauges.length && gauges[gaugeIndex].t <= reading.read_at) {
        const gauge = gauges[gaugeIndex++];
        if (gauge.meter != null && (!anchor || gauge.t >= anchor.t)) anchor = gauge;
      }
      if (gauges[gaugeIndex - 1]?.t !== reading.read_at && anchor?.t !== reading.read_at) {
        points.push({ t: reading.read_at, level: estimate(reading, anchor) });
      }
    }
  }
  return points.sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
}

// Meter use and days since the latest refill, or null without a meter value at the refill.
export function usageSinceRefill(readings, refills) {
  const refill = refills.at(-1);
  const last = readings.at(-1);
  if (!refill || !last) return null;
  if (refill.filled_at > last.read_at) return { liters: 0, days: 0, perDay: null };
  const meter = refillMeter(readings, refill);
  if (meter == null) return null;
  const liters = last.meter - meter;
  const days = elapsedDays(refill.filled_at, last.read_at);
  return { liters, days, perDay: days > 0 ? liters / days : null };
}

// Days from `nowWall` until the tank runs empty at a constant daily rate.
export function forecast(state, perDay, nowWall = localWallMs()) {
  if (!state || !(perDay > 0)) return null;
  const runsOut = wallMs(state.asOf) + (state.level / perDay) * DAY_MS;
  if (Number.isNaN(new Date(runsOut).getTime())) return null;
  return { runsOut, daysLeft: Math.max(0, (runsOut - nowWall) / DAY_MS) };
}
