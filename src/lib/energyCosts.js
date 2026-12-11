import { chronologyKey, formatObservation } from './time.js';

export function availableOilLitres(tankSize, level) {
  if (!Number.isFinite(tankSize) || !Number.isFinite(level) || level < 0 || tankSize <= level) return null;
  return Math.floor((tankSize - level) * 10) / 10;
}

export function estimateOilCost(litres, pricePerLitre) {
  if (!Number.isFinite(litres) || litres <= 0 || !Number.isFinite(pricePerLitre) || pricePerLitre <= 0) return null;
  const cost = litres * pricePerLitre;
  return Number.isFinite(cost) ? cost : null;
}

function shareOfCalendarYears(from, to, timeZone) {
  const start = chronologyKey(from, timeZone);
  const end = chronologyKey(to, timeZone);
  const firstYear = Number(formatObservation(from, timeZone).slice(0, 4));
  const lastYear = Number(formatObservation(to, timeZone).slice(0, 4));
  let share = 0;
  let yearStart = chronologyKey(`${String(firstYear).padStart(4, '0')}-01-01T00:00`, timeZone);
  for (let year = firstYear; year <= lastYear && yearStart < end; year++) {
    const nextYear = chronologyKey(`${String(year + 1).padStart(4, '0')}-01-01T00:00`, timeZone);
    share += (Math.min(end, nextYear) - Math.max(start, yearStart)) / (nextYear - yearStart);
    yearStart = nextYear;
  }
  return share;
}

export function estimateGasCost(intervals, tariff, timeZone) {
  const relevant = intervals.filter(({ from }) => formatObservation(from, timeZone).slice(0, 10) >= tariff.validFrom);
  if (!relevant.length || relevant.some(({ liters, days }) => !Number.isFinite(liters) || liters < 0 ||
    !Number.isFinite(days) || days <= 0)) return null;

  const cubicMetres = relevant.reduce((sum, { liters }) => sum + liters, 0);
  const kWh = cubicMetres * tariff.calorificValue * tariff.conditionNumber;
  const baseCost = tariff.annualBasePrice * relevant.reduce((share, { from, to }) =>
    share + shareOfCalendarYears(from, to, timeZone), 0);
  const cost = kWh * tariff.pricePerKwh + baseCost;
  if (!Number.isFinite(cost) || !Number.isFinite(kWh)) return null;
  return {
    kWh, baseCost, cost, from: relevant[0].from, to: relevant.at(-1).to,
    partial: relevant.length < intervals.length,
  };
}

export function priceDate(period) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(period)) return null;
  const time = Date.parse(`${period}T00:00Z`);
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== period) return null;
  return time;
}
