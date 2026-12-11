import { chronologyKey } from './time.js';

const rate = (value, days) => {
  const perDay = value != null && days > 0 ? value / days : null;
  return Number.isFinite(perDay) ? perDay : null;
};

// Keep the end of each reading interval on the time axis, with the full interval available for inspection.
export function usageTrend(intervals) {
  return intervals.map(({ end, from, to, days, liters, house, garden, rateSuppressed }) => ({
    time: end,
    from,
    to,
    days,
    amount: liters,
    total: rateSuppressed ? null : rate(liters, days),
    house: rateSuppressed ? null : rate(house, days),
    garden: rateSuppressed ? null : rate(garden, days),
    ...(rateSuppressed && { rateSuppressed }),
  }));
}

export function tankTrend(levels, timeZone) {
  const byTime = new Map();
  for (const { t, level, source } of levels) {
    // When multiple records share a minute, the last observation is the level at that time.
    const time = chronologyKey(t, timeZone);
    byTime.set(time, { time, to: t, level: Number.isFinite(level) ? level : null, source });
  }
  return [...byTime.values()];
}

export function trendTicks(data) {
  const count = Math.min(5, data.length);
  if (count < 2) return data.map(({ time }) => time);
  return Array.from({ length: count }, (_, index) => data[Math.round(index * (data.length - 1) / (count - 1))].time);
}
