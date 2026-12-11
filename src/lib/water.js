// House and total garden shares require every linked meter at both ends of an interval.
export function pairWater(mainIntervals, gardenReadings) {
  const gardenAt = gardenReadings.map((readings) => new Map(readings.map((r) => [r.read_at, r.meter])));
  return mainIntervals.map((iv) => {
    let garden = 0;
    for (const readings of gardenAt) {
      const from = readings.get(iv.from);
      const to = readings.get(iv.to);
      if (from == null || to == null) return { ...iv, garden: null, house: null };
      garden += to - from;
    }
    // Allow roundoff from decimal meter readings, but do not report negative household use.
    if (garden - iv.liters > 1e-9) return { ...iv, garden: null, house: null };
    return { ...iv, garden: Math.min(garden, iv.liters), house: Math.max(0, iv.liters - garden) };
  });
}
