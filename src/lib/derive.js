import { chronologyKey } from './time.js';

export const DAY_MS = 86_400_000;

// Local wall-clock time as ms. Real timestamps would shift across DST and can reverse order.
export function wallMs(readAt) {
  return chronologyKey(readAt);
}

export const localWallMs = (date = new Date()) => date.getTime() - date.getTimezoneOffset() * 60_000;

export const elapsedDays = (from, to, timeZone) => (chronologyKey(to, timeZone) - chronologyKey(from, timeZone)) / DAY_MS;

// Turns cumulative meter readings into consumption intervals between neighbours.
export function buildIntervals(readings, timeZone) {
  const intervals = [];
  for (let i = 1; i < readings.length; i++) {
    const from = readings[i - 1];
    const to = readings[i];
    const liters = to.meter - from.meter;
    const end = chronologyKey(to.read_at, timeZone);
    const start = chronologyKey(from.read_at, timeZone);
    const days = (end - start) / DAY_MS;
    if (days <= 0) continue;
    intervals.push({
      id: to.id,
      from: from.read_at,
      to: to.read_at,
      end,
      days,
      liters,
      perDay: liters / days,
    });
  }
  return intervals;
}

// Keeps intervals that end within the last `days` days. null means all.
export function filterRange(intervals, days, now = new Date(), timeZone) {
  if (days === null) return intervals;
  const since = (timeZone ? now.getTime() : localWallMs(now)) - days * DAY_MS;
  return intervals.filter((iv) => iv.end >= since);
}

// Dashboard totals use only complete gaps between readings inside the selected window.
export function measuredIntervals(intervals, days, nowWall, timeZone) {
  if (days === null) return intervals;
  const start = nowWall - days * DAY_MS;
  return intervals.filter((iv) => iv.end <= nowWall && chronologyKey(iv.from, timeZone) >= start);
}

// Consumption over intervals that end inside the window.
export function windowStats(intervals, days, now = new Date(), timeZone) {
  const inWindow = filterRange(intervals, days, now, timeZone);
  const liters = inWindow.reduce((sum, iv) => sum + iv.liters, 0);
  const spanDays = inWindow.reduce((sum, iv) => sum + iv.days, 0);
  return { liters, spanDays, perDay: spanDays > 0 ? liters / spanDays : null };
}
