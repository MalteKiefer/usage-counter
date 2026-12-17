import { DAY_MS, measuredIntervals } from './derive.js';
import { estimateUtilityCost } from './energyCosts.js';
import { monthIntervals } from './house.js';
import { KWH_KINDS } from './meters.js';
import { chronologyKey } from './time.js';

export const HEAT_KINDS = ['heatpump', 'heat_output', 'solarthermal'];
export const ELECTRIC_KINDS = ['power', 'pv', 'feedin', 'heatpump'];

export function balanceMeters(meters, view) {
  const kinds = view === 'heat' ? HEAT_KINDS : view === 'electricity' ? ELECTRIC_KINDS : KWH_KINDS;
  return meters.filter(({ kind }) => kinds.includes(kind));
}

// Work on shared observation boundaries. Keep intermediate readings on an individual
// meter intact and never split one of its intervals by guessing a partial reading.
export function energySeries(meters, readings, range, now, zone) {
  if (!meters.length) return [];
  const registers = meters.map(({ id }) => new Map((readings.get(id) ?? []).map(
    (row) => [chronologyKey(row.read_at, zone), row],
  )));
  const times = [...registers[0].keys()].filter((time) => registers.every((rows) => rows.has(time))).sort((a, b) => a - b);
  const intervals = [];
  for (let i = 1; i < times.length; i++) {
    const start = times[i - 1];
    const end = times[i];
    const days = (end - start) / DAY_MS;
    const values = {};
    const amounts = {};
    registers.forEach((rows, j) => {
      const meter = meters[j];
      const delta = rows.get(end).meter - rows.get(start).meter;
      amounts[meter.id] = delta;
      values[meter.kind] = (values[meter.kind] ?? 0) + delta;
    });
    intervals.push({
      from: registers[0].get(start).read_at, to: registers[0].get(end).read_at,
      end, days, values, amounts,
    });
  }
  return range.month ? monthIntervals(intervals, range.month, zone) : measuredIntervals(intervals, range.days, now, zone);
}

export function balance(values) {
  const { power, pv, feedin, heatpump, heat_output: output, solarthermal: solar } = values;
  const self = pv != null && feedin != null && feedin <= pv + 1e-8 ? Math.max(0, pv - feedin) : null;
  const hasPV = pv != null || feedin != null;
  const total = power == null || (hasPV && self == null) ? null : power + (self ?? 0);
  const heat = output == null && solar == null ? null : (output ?? 0) + (solar ?? 0);
  return {
    ...values, total, heat, self,
    autonomy: total > 0 && self != null ? self / total * 100 : null,
    ownShare: pv > 0 && self != null ? self / pv * 100 : null,
    efficiency: heatpump > 0 && output != null ? output / heatpump : null,
  };
}

export function summarizeEnergy(intervals, meters, timeZone) {
  if (!intervals.length) return {};
  const sums = {};
  let days = 0;
  let invalidSplit = false;
  for (const interval of intervals) {
    for (const [kind, value] of Object.entries(interval.values)) sums[kind] = (sums[kind] ?? 0) + value;
    if (interval.values.feedin > interval.values.pv + 1e-8) invalidSplit = true;
    days += interval.days;
  }
  const totals = balance(sums);
  if (invalidSplit) Object.assign(totals, { total: null, self: null, autonomy: null, ownShare: null });

  // One grid contract per import register. Pump electricity is already in the grid
  // balance and production value is not a second credit on top of feed-in revenue.
  function costFor(kind) {
    const matching = meters.filter((meter) => meter.kind === kind);
    if (!matching.length) return null;
    let cost = 0;
    for (const meter of matching) {
      if (!meter.utilityTariff) return null;
      const rows = intervals.map((row) => ({ ...row, liters: row.amounts[meter.id] }));
      const estimate = estimateUtilityCost(rows, meter.utilityTariff, timeZone, false, kind);
      if (!estimate || estimate.partial) return null;
      cost += estimate.cost;
    }
    return cost;
  }
  const gridCost = costFor('power');
  const credit = costFor('feedin');
  const cost = gridCost != null && (sums.feedin == null || credit != null) ? gridCost - (credit ?? 0) : null;
  return {
    ...totals, days, invalidSplit, gridCost, credit, cost,
    pumpCost: costFor('heatpump'), thermalValue: costFor('solarthermal'),
    pvValue: costFor('pv'), pumpHeatValue: costFor('heat_output'),
  };
}
