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
    return { ...iv, garden, house: iv.liters - garden };
  });
}
