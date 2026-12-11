export const DAY_MS = 86_400_000;

// Local wall-clock time as ms. Real timestamps would shift across DST and can reverse order.
export function wallMs(readAt) {
  return Date.parse(`${readAt}:00Z`);
}

export const localWallMs = (date = new Date()) => date.getTime() - date.getTimezoneOffset() * 60_000;

export const elapsedDays = (from, to) => (wallMs(to) - wallMs(from)) / DAY_MS;

// Turns cumulative meter readings into consumption intervals between neighbours.
export function buildIntervals(readings) {
  const intervals = [];
  for (let i = 1; i < readings.length; i++) {
    const from = readings[i - 1];
    const to = readings[i];
    const liters = to.meter - from.meter;
    const end = wallMs(to.read_at);
    const days = (end - (intervals.at(-1)?.end ?? wallMs(from.read_at))) / DAY_MS;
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
export function filterRange(intervals, days, now = new Date()) {
  if (days === null) return intervals;
  const since = localWallMs(now) - days * DAY_MS;
  return intervals.filter((iv) => iv.end >= since);
}

// Dashboard totals use only complete gaps between readings inside the selected window.
export function measuredIntervals(intervals, days, nowWall) {
  if (days === null) return intervals;
  const start = nowWall - days * DAY_MS;
  return intervals.filter((iv) => iv.end <= nowWall && wallMs(iv.from) >= start);
}

// Consumption over intervals that end inside the window.
export function windowStats(intervals, days, now = new Date()) {
  const inWindow = filterRange(intervals, days, now);
  const liters = inWindow.reduce((sum, iv) => sum + iv.liters, 0);
  const spanDays = inWindow.reduce((sum, iv) => sum + iv.days, 0);
  return { liters, spanDays, perDay: spanDays > 0 ? liters / spanDays : null };
}
