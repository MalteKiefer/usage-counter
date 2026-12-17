import { chronologyKey, formatObservation } from './time.js';

export function medium(meter) {
  if (meter.kind === 'gas' && meter.tank_size != null) return 'lpg';
  if (meter.sub_of != null) return 'garden';
  return meter.kind;
}

// Attribute only complete measurement gaps to a month. The matching time on
// the first of the next month is a valid closing reading (e.g. 1 July to 1 August).
export function monthIntervals(intervals, month, timeZone) {
  return intervals.filter(({ from, to }) => {
    const start = formatObservation(from, timeZone);
    const end = formatObservation(to, timeZone);
    if (!start.startsWith(month)) return false;
    if (end.startsWith(month)) return true;
    const next = new Date(month + '-01T00:00Z');
    next.setUTCMonth(next.getUTCMonth() + 1);
    return end.startsWith(next.toISOString().slice(0, 10)) && end.slice(11) <= start.slice(11);
  });
}

// Never add a partial garden share to a total for a longer period.
export function gardenBreakdown(intervals, meters, readingsByMeter, zone) {
  const edges = intervals.map(({ from, to }) => [chronologyKey(from, zone), chronologyKey(to, zone)]);
  return meters.map((meter) => {
    const values = new Map((readingsByMeter.get(meter.id) ?? []).map(
      (row) => [chronologyKey(row.read_at, zone), row.meter],
    ));
    let amount = 0;
    for (const [from, to] of edges) {
      if (!values.has(from) || !values.has(to)) {
        return { meter, amount: null, missing: values.has(from) ? to : from };
      }
      const used = values.get(to) - values.get(from);
      if (used < 0) return { meter, amount: null };
      amount += used;
    }
    return { meter, amount: edges.length ? amount : null };
  });
}

// Keep the balance immediately before and after a delivery at the same instant.
// A closed month must never be extended by today's balance or a forecast.
export function stockTimeline(stock, source, timeZone, includeToday) {
  const points = [];
  for (const { t, level, source: origin, delivered } of stock.levels) {
    if (level == null) continue;
    const time = chronologyKey(t, timeZone);
    if (delivered && level >= delivered) {
      points.push({ time, amount: level - delivered, value: level - delivered, label: 'house.before' });
    }
    points.push({ time, amount: level, value: level, delivered, label: source + '.source.' + origin });
  }
  const last = points.at(-1);
  const current = stock.projection ?? stock.state;
  if (!includeToday || !last || !current || last.time !== chronologyKey(stock.state.asOf, timeZone)) {
    return { points, position: points.length - 1 };
  }
  const currentTime = chronologyKey(current.asOf, timeZone);
  const hasForecast = stock.reach?.daysLeft > 0;
  if (stock.projection && currentTime > last.time) {
    last.forecast = last.value;
    points.push({ time: currentTime, value: current.level, forecast: current.level, label: 'house.approx' });
  }
  const position = points.length - 1;
  if (hasForecast) {
    points[position].forecast = current.level;
    for (let step = 1; step <= 12; step++) {
      const value = current.level * (1 - step / 12);
      points.push({ time: currentTime + (stock.reach.runsOut - currentTime) * step / 12,
        forecast: value, value, label: 'house.next' });
    }
  }
  return { points, position, hasForecast, currentTime: stock.projection ? currentTime : null };
}
