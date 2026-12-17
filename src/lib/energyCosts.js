import { meterFlow } from './meters.js';
import { chronologyKey, formatObservation } from './time.js';

export function availableOilLitres(tankSize, level) {
  if (!Number.isFinite(tankSize) || !Number.isFinite(level) || level < 0 || tankSize <= level) return null;
  const capacityTenths = tankSize * 10;
  const levelTenths = level * 10;
  if (Number.isSafeInteger(capacityTenths) && Number.isSafeInteger(levelTenths)) {
    return (capacityTenths - levelTenths) / 10;
  }
  return Math.floor((tankSize - level) * 10) / 10;
}

export function estimateOilCost(litres, pricePerLitre) {
  if (!Number.isFinite(litres) || litres <= 0 || !Number.isFinite(pricePerLitre) || pricePerLitre <= 0) return null;
  const cost = litres * pricePerLitre;
  return Number.isFinite(cost) ? cost : null;
}

// Refills arrive in chronological order. Keep the currency of the actual delivery.
export function lastOilPrice(refills) {
  const paid = refills.findLast(({ total_eur, liters }) =>
    Number.isFinite(total_eur) && total_eur > 0 && Number.isFinite(liters) && liters > 0);
  if (!paid) return null;
  const price = paid.total_eur / paid.liters;
  return Number.isFinite(price) && price > 0
    ? { price, currency: paid.currency ?? 'EUR', date: paid.filled_at }
    : null;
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

function tariffUsage(intervals, tariff, timeZone) {
  const relevant = intervals.filter(({ from }) => formatObservation(from, timeZone).slice(0, 10) >= tariff.validFrom);
  if (!relevant.length || relevant.some(({ liters, days }) => !Number.isFinite(liters) || liters < 0 ||
    !Number.isFinite(days) || days <= 0)) return null;
  return {
    relevant,
    volume: relevant.reduce((sum, { liters }) => sum + liters, 0),
    yearShare: relevant.reduce((share, { from, to }) => share + shareOfCalendarYears(from, to, timeZone), 0),
    from: relevant[0].from, to: relevant.at(-1).to,
    partial: relevant.length < intervals.length,
  };
}

export function estimateGasCost(intervals, tariff, timeZone) {
  const usage = tariffUsage(intervals, tariff, timeZone);
  if (!usage) return null;
  const { volume, yearShare, from, to, partial } = usage;
  const kWh = volume * tariff.calorificValue * tariff.conditionNumber;
  const baseCost = tariff.annualBasePrice * yearShare;
  const cost = kWh * tariff.pricePerKwh + baseCost;
  return Number.isFinite(cost) && Number.isFinite(kWh) ? { kWh, baseCost, cost, from, to, partial } : null;
}

export function estimateUtilityCost(intervals, tariff, timeZone, hasGarden, kind) {
  const usage = tariffUsage(intervals, tariff, timeZone);
  if (!usage) return null;
  const { relevant, volume, yearShare, from, to, partial } = usage;
  // A fixed charge reduces export income or the value of generated energy.
  const credit = ['export', 'yield'].includes(meterFlow(kind));
  const fee = tariff.annualBasePrice * yearShare;
  const baseCost = credit && fee ? -fee : fee;
  const supply = volume * tariff.pricePerUnit;
  const wastewaterPrice = tariff.wastewaterPricePerM3 ?? 0;
  const wastewaterBase = (tariff.wastewaterAnnualBasePrice ?? 0) * yearShare;
  const wastewaterIncomplete = Boolean(wastewaterPrice && hasGarden &&
    relevant.some(({ house }) => !Number.isFinite(house)));
  const wastewaterVolume = hasGarden
    ? relevant.reduce((sum, { house }) => sum + (house ?? 0), 0)
    : volume;
  const wastewater = wastewaterIncomplete ? null : wastewaterVolume * wastewaterPrice;
  const cost = supply + baseCost + (wastewater ?? 0) + wastewaterBase;
  return Number.isFinite(cost)
    ? { volume, supply, baseCost, wastewater, wastewaterBase, wastewaterVolume, wastewaterIncomplete, cost, from, to, partial }
    : null;
}

export function priceDate(period) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(period)) return null;
  const time = Date.parse(`${period}T00:00Z`);
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== period) return null;
  return time;
}
