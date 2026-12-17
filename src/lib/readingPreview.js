import { DAY_MS } from './derive.js';
import { chronologyKey } from './time.js';

// Use the preceding entry at the selected time, including on backdated reads.
export function readingPreview(readings, meter, readAt, timeZone) {
  if (!readAt) return {};
  const time = chronologyKey(readAt, timeZone);
  let low = 0;
  let high = readings.length;
  while (low < high) {
    const index = Math.floor((low + high) / 2);
    if (chronologyKey(readings[index].read_at, timeZone) < time) low = index + 1;
    else high = index;
  }
  const previous = readings[low - 1];
  const next = readings[low];
  if (!Number.isFinite(meter)) return { previous };
  if (next && chronologyKey(next.read_at, timeZone) === time) return { previous, invalid: 'form.invalidDup' };
  if (previous && meter < previous.meter) return { previous, invalid: 'form.invalidLow' };
  if (next && meter > next.meter) return { previous, invalid: 'form.invalidHigh' };
  if (!previous) return {};
  const amount = meter - previous.meter;
  const days = (time - chronologyKey(previous.read_at, timeZone)) / DAY_MS;
  return { previous, amount, days, perDay: amount / days };
}
