import { DAY_MS, buildIntervals, elapsedDays, localWallMs } from './derive.js';
import { chronologyKey } from './time.js';

// A refill without level_after leaves the tank full.
const startLevel = (refill, tankSize) => refill.level_after ?? tankSize;

const refillMeter = (readings, refill, timeZone) => refill.meter
  ?? readings.find((r) => chronologyKey(r.read_at, timeZone) === chronologyKey(refill.filled_at, timeZone))?.meter
  ?? null;

// A measured level can anchor the oil calculation if the counter is known at that moment.
function counterAt(readings, time) {
  let first = 0;
  let end = readings.length;
  while (first < end) {
    const middle = Math.floor((first + end) / 2);
    if (readings[middle].time < time) first = middle + 1;
    else end = middle;
  }
  const next = readings[first];
  if (next?.time === time) return next.meter;
  const previous = readings[first - 1];
  if (!previous || !next) return null;
  const share = (time - previous.time) / (next.time - previous.time);
  return previous.meter + (next.meter - previous.meter) * share;
}

// A delivery adds its quantity to the remaining stock. A stocktake in the same
// minute already includes the delivery, regardless of which form recorded it.
export function woodUsage(readings, refills, gauges, timeZone) {
  const byTime = new Map();
  function event(t) {
    const time = chronologyKey(t, timeZone);
    if (!byTime.has(time)) byTime.set(time, { time, t, delivered: 0 });
    return byTime.get(time);
  }
  for (const refill of refills) {
    const point = event(refill.filled_at);
    point.delivered += refill.liters;
    if (refill.meter != null) point.meter = refill.meter;
    if (refill.level_after != null) point.after = refill.level_after;
    else if (point.after != null) point.after += refill.liters;
  }
  for (const reading of readings) {
    const point = event(reading.read_at);
    point.id = reading.id;
    point.meter = reading.meter;
    if (reading.tank_level != null) point.observed = reading.tank_level;
  }
  for (const gauge of gauges) event(gauge.read_at).observed = gauge.level;
  const events = [...byTime.values()].sort((a, b) => a.time - b.time);
  const counters = events.filter((point) => point.meter != null)
    .map(({ t, time, meter, id }) => ({ read_at: t, time, meter, id }));
  if (counters.length >= 2) {
    return { events, counters, intervals: buildIntervals(counters, timeZone), derived: false };
  }

  // A wood store need not have a counter. Account for all deliveries between
  // consecutive known stocks. An unexplained increase is not negative usage.
  const intervals = [];
  let previous;
  let received = 0;
  for (const point of events) {
    received += point.delivered;
    // The form makes the empty opening balance explicit when the first event
    // is a delivery without a known level.
    const level = point.observed ?? point.after ?? (!previous && point.delivered ? point.delivered : null);
    if (level == null) continue;
    if (previous) {
      const days = (point.time - previous.time) / DAY_MS;
      const amount = previous.level + received - level;
      if (amount >= -1e-9) {
        const liters = Math.max(0, amount);
        intervals.push({ from: previous.t, to: point.t, end: point.time, days, liters, perDay: liters / days });
      }
    }
    previous = { level, time: point.time, t: point.t };
    received = 0;
  }
  return { events, counters: [], intervals, derived: true };
}

// Recompute after backdated edits. Bracketed events use interpolated counter
// values. A later delivery advances the estimate only to its own timestamp.
export function woodLevels({ events, counters, intervals, derived }, rate) {
  const levels = [];
  let previous;
  let index = 0;
  for (const { time, t, observed, after, delivered, meter: reading } of events) {
    const absolute = observed ?? after;
    if (absolute == null && !delivered && (derived || !previous)) continue;
    let meter = reading ?? counterAt(counters, time);
    let level = absolute;
    if (absolute == null) {
      let remaining = previous?.level ?? 0;
      if (previous) {
        if (previous.meter != null && meter != null) {
          // Interpolation cannot consume the new delivery before it arrives.
          // Carry the actual difference forward to the next counter reading.
          if (reading == null) meter = Math.min(meter, previous.meter + remaining);
          remaining -= meter - previous.meter;
        } else if (derived || time > counters.at(-1).time) {
          while (intervals[index]?.end < time) index++;
          const daily = intervals[index]?.perDay ?? rate ?? 0;
          remaining -= daily * ((time - previous.time) / DAY_MS);
        }
      }
      level = Math.max(0, remaining) + delivered;
    }
    const source = observed != null ? 'measured' : after != null ? 'refill' : 'estimated';
    levels.push({ t, level, source, delivered });
    previous = { time, meter, level };
  }
  return levels;
}

export function gaugePoints(readings, tankLevels = [], timeZone, useCounter = true) {
  const counterReadings = useCounter && tankLevels.length
    ? readings.map((r) => ({ time: chronologyKey(r.read_at, timeZone), meter: r.meter }))
    : [];
  const fromReadings = readings
    .filter((r) => r.tank_level != null)
    .map((r) => ({ t: r.read_at, time: chronologyKey(r.read_at, timeZone), level: r.tank_level, meter: r.meter }));
  const fromEntries = tankLevels.map((g) => {
    const time = chronologyKey(g.read_at, timeZone);
    return { t: g.read_at, time, level: g.level, meter: counterAt(counterReadings, time) };
  });
  return [...fromReadings, ...fromEntries].sort((a, b) => a.time - b.time);
}

function estimate(reading, anchor) {
  if (anchor?.level == null || anchor.meter == null) return null;
  return Math.max(0, anchor.level - Math.max(0, reading.meter - anchor.meter));
}

// Best known tank level at the last observation, using the oil counter when its baseline is known.
export function tankState(readings, refills, tankSize, tankLevels = [], useCounter = true, timeZone) {
  const refill = refills.at(-1);
  const last = readings.at(-1);
  const gauges = gaugePoints(readings, tankLevels, timeZone, useCounter);
  const newest = gauges.at(-1);
  const refillTime = refill ? chronologyKey(refill.filled_at, timeZone) : -Infinity;
  const readingTime = last ? chronologyKey(last.read_at, timeZone) : -Infinity;
  const gaugeState = newest ? { level: newest.level, asOf: newest.t, source: 'measured' } : null;
  const refillLevel = refill ? startLevel(refill, tankSize) : null;
  const refillState = refillLevel == null ? null : { level: refillLevel, asOf: refill.filled_at, source: 'refill' };
  const lastObservation = newest && newest.time >= refillTime ? gaugeState : refillState;
  if (!useCounter || readingTime <= Math.max(refillTime, newest?.time ?? -Infinity)) return lastObservation;

  const measured = gauges.findLast((g) => g.meter != null && g.time >= refillTime);
  const anchor = measured ?? (refillState && { level: refillLevel, meter: refillMeter(readings, refill, timeZone) });
  const level = estimate(last, anchor);
  return level == null ? lastObservation : { level, asOf: last.read_at, source: 'estimated' };
}

// Project only the time after the last known level. Any prior counter consumption is already included.
export function projectTankLevel(state, perDay, nowWall, timeZone, useCounter = true) {
  if (!useCounter || !state || !Number.isFinite(perDay) || perDay <= 0) return null;
  const days = (nowWall - chronologyKey(state.asOf, timeZone)) / DAY_MS;
  if (!Number.isFinite(days) || days <= 0) return null;
  return {
    level: Math.max(0, state.level - perDay * days),
    asOf: new Date(nowWall).toISOString().slice(0, 16) + (timeZone ? 'Z' : ''),
  };
}

// Level at every reading, gauge observation and refill, sorted by time.
export function levelHistory(readings, refills, tankSize, tankLevels = [], useCounter = true, timeZone) {
  const gauges = gaugePoints(readings, tankLevels, timeZone, useCounter);
  const recordedRefills = refills.map((refill) => ({
    t: refill.filled_at, time: chronologyKey(refill.filled_at, timeZone),
    level: startLevel(refill, tankSize), source: 'refill', meter: refill.meter, delivered: refill.liters,
  }));
  const points = [...recordedRefills, ...gauges.map((g) => ({ ...g, source: 'measured' }))];
  if (useCounter) {
    const byTime = readings.map((reading) => ({ ...reading, time: chronologyKey(reading.read_at, timeZone) }));
    const meterByTime = new Map(byTime.map((r) => [r.time, r.meter]));
    let refillIndex = 0;
    let gaugeIndex = 0;
    let anchor = null;
    for (const reading of byTime) {
      while (refillIndex < recordedRefills.length && recordedRefills[refillIndex].time <= reading.time) {
        const refill = recordedRefills[refillIndex++];
        anchor = { ...refill, meter: refill.meter ?? meterByTime.get(refill.time) };
      }
      while (gaugeIndex < gauges.length && gauges[gaugeIndex].time <= reading.time) {
        const gauge = gauges[gaugeIndex++];
        if (gauge.meter != null && (!anchor || gauge.time >= anchor.time)) anchor = gauge;
      }
      if (gauges[gaugeIndex - 1]?.time !== reading.time && anchor?.time !== reading.time) {
        const level = estimate(reading, anchor);
        points.push({ t: reading.read_at, time: reading.time, level, source: level === null ? null : 'estimated' });
      }
    }
  }
  return points.sort((a, b) => a.time - b.time).map(({ t, level, source, delivered }) =>
    delivered ? { t, level, source, delivered } : { t, level, source });
}

// Meter use and days since the latest refill, or null without a meter value at the refill.
export function usageSinceRefill(readings, refills, timeZone) {
  const refill = refills.at(-1);
  const last = readings.at(-1);
  if (!refill || !last) return null;
  const days = elapsedDays(refill.filled_at, last.read_at, timeZone);
  if (days < 0) return { liters: 0, days: 0, perDay: null };
  const meter = refillMeter(readings, refill, timeZone);
  if (meter == null) return null;
  const liters = last.meter - meter;
  return { liters, days, perDay: days > 0 ? liters / days : null };
}

// Days from `nowWall` until the tank runs empty at a constant daily rate.
export function forecast(state, perDay, nowWall = localWallMs(), timeZone) {
  if (!state || !(perDay > 0)) return null;
  const runsOut = chronologyKey(state.asOf, timeZone) + (state.level / perDay) * DAY_MS;
  if (Number.isNaN(new Date(runsOut).getTime())) return null;
  return { runsOut, daysLeft: Math.max(0, (runsOut - nowWall) / DAY_MS) };
}
