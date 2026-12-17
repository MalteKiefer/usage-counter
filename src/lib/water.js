import { buildIntervals } from './derive.js';
import { chronologyKey } from './time.js';

export const MIN_WATER_RATE_DAYS = 1 / 24;
export const MAX_WATER_CORRECTIONS = 500;

export function selectWaterCorrection(selected, proposal, checked) {
  if (checked && selected.size >= MAX_WATER_CORRECTIONS) return selected;
  const next = new Set(selected);
  if (checked) next.add(proposal);
  else next.delete(proposal);
  return next;
}

export function buildWaterIntervals(readings, timeZone) {
  return buildIntervals(readings, timeZone).map((interval) =>
    interval.days < MIN_WATER_RATE_DAYS ? { ...interval, perDay: null, rateSuppressed: true } : interval);
}

// Ask for confirmation when unseparated digits could be litres from a three-place display.
export function possibleWaterScale(value, previous) {
  if (!Number.isSafeInteger(value) || value < 1000 || previous == null || value < Math.max(1, previous) * 5) return null;
  const candidate = value / 1000;
  return candidate >= previous && candidate - previous <= Math.max(3, previous * 0.1) ? candidate : null;
}

// House and total garden shares require every linked meter at both ends of an interval.
export function pairWater(mainIntervals, gardenReadings, timeZone) {
  const gardenAt = gardenReadings.map((readings) => new Map(readings.map((r) => [chronologyKey(r.read_at, timeZone), r.meter])));
  return mainIntervals.map((iv) => {
    let garden = 0;
    for (const readings of gardenAt) {
      const from = readings.get(chronologyKey(iv.from, timeZone));
      const to = readings.get(chronologyKey(iv.to, timeZone));
      if (from == null || to == null || to < from) return { ...iv, garden: null, house: null };
      garden += to - from;
    }
    // Allow roundoff from decimal meter readings, but do not report negative household use.
    if (garden - iv.liters > 1e-9) return { ...iv, garden: null, house: null };
    return { ...iv, garden: Math.min(garden, iv.liters), house: Math.max(0, iv.liters - garden) };
  });
}
