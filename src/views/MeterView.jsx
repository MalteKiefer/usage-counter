import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import EntryCard from '../components/EntryCard.jsx';
import Ledger from '../components/Ledger.jsx';
import MeterForm from '../components/MeterForm.jsx';
import RefillForm from '../components/RefillForm.jsx';
import StatCards from '../components/StatCards.jsx';
import TankCard from '../components/TankCard.jsx';
import TankLevelForm from '../components/TankLevelForm.jsx';
import WindowCards from '../components/WindowCards.jsx';
import { meterCharts, tankChart, waterCharts } from '../lib/charts.js';
import { buildIntervals, filterRange, localWallMs, monthlyTotals, summarize, windowStats } from '../lib/derive.js';
import { fmt, fmtDateTime, fmtMoney, fmtWallDate } from '../lib/format.js';
import { forecast, levelHistory, tankState, usageSinceRefill } from '../lib/tank.js';
import { tankUnitLabel } from '../lib/units.js';
import { convertTank, DEFAULT_LPG_DENSITY, isTankMeter } from '../lib/meters.js';
import { unitsFor } from '../lib/units.js';
import { pairWater } from '../lib/water.js';
import { useT } from '../i18n.js';

const WINDOWS = [30, 90, 120];
const RATE_DAYS = 90;
const ChartTabs = lazy(() => import('../components/ChartTabs.jsx'));

const withUnit = (value, unit, digits) => (value == null ? 'n/a' : `${fmt(value, digits)} ${unit}`);

// Garden and house shares exist only where both meters were read, so sum what is known.
function shareSum(paired, key) {
  const known = paired.filter((p) => p[key] != null);
  return known.length ? known.reduce((s, p) => s + p[key], 0) : null;
}

const gardenSub = (value, t, unit) =>
  value == null ? t('stat.noGardenShare') : t('stat.ofWhich', { v: `${fmt(value, 3)} ${unit}` });

const withIntervals = (rows, intervals) => {
  const byId = new Map(intervals.map((iv) => [iv.id, iv]));
  return rows.map((r) => ({ ...r, iv: byId.get(r.id) ?? null }));
};

function readingColumns(units, extra = []) {
  const { unit, digits } = units;
  return [
    { key: 'date', label: 'col.date', render: (r) => fmtDateTime(r.read_at) },
    { key: 'meter', label: 'col.meter', num: true, render: (r) => `${fmt(r.meter, digits)} ${unit}` },
    ...extra,
    { key: 'usage', label: 'col.usage', num: true, render: (r) => (r.iv ? `${fmt(r.iv.liters, digits)} ${unit}` : 'n/a') },
    { key: 'days', label: 'col.days', num: true, render: (r) => (r.iv ? fmt(r.iv.days) : 'n/a') },
    { key: 'perDay', label: 'col.perDay', num: true, render: (r) => (r.iv ? fmt(r.iv.perDay, digits) : 'n/a') },
    { key: 'note', label: 'col.note', muted: true, render: (r) => r.note },
  ];
}

// Tank values are shown in the unit of the tank: litres for oil, litres or kilograms for gas.
const anzeigerColumn = (tankUnit) => ({
  key: 'gauge',
  label: 'col.gauge',
  num: true,
  render: (r) => (r.tank_level != null ? `ca. ${fmt(r.tank_level)} ${tankUnit}` : 'n/a'),
});

const refillColumns = (tankUnit, meterUnit) => [
  { key: 'date', label: 'col.date', render: (r) => fmtDateTime(r.filled_at) },
  { key: 'meter', label: 'col.meter', num: true, render: (r) => (r.meter != null ? `${fmt(r.meter, 3)} ${meterUnit}` : 'n/a') },
  { key: 'amount', label: 'col.amount', num: true, render: (r) => `${fmt(r.liters)} ${tankUnit}` },
  { key: 'price', label: 'col.price', num: true, render: (r) => (r.total_eur != null ? fmtMoney(r.total_eur) : 'n/a') },
  {
    key: 'ppl',
    label: 'col.pricePerLiter',
    num: true,
    render: (r) => (r.total_eur != null ? fmtMoney(r.total_eur / r.liters) : 'n/a'),
  },
  {
    key: 'levelAfter',
    label: 'col.levelAfter',
    num: true,
    render: (r, t) => (r.level_after != null ? `${fmt(r.level_after)} ${tankUnit}` : t('ledger.full')),
  },
  { key: 'note', label: 'col.note', muted: true, render: (r) => r.note },
];

const gaugeColumns = (tankUnit) => [
  { key: 'date', label: 'col.date', render: (r) => fmtDateTime(r.read_at) },
  { key: 'level', label: 'col.level', num: true, render: (r) => `ca. ${fmt(r.level)} ${tankUnit}` },
  { key: 'note', label: 'col.note', muted: true, render: (r) => r.note },
];

// One meter of the selected object. Its readings, charts and forms; a tank belongs to its meter.
export default function MeterView({ meter, meters, readings, refills, tankLevels, range, actions }) {
  const t = useT();
  const units = useMemo(() => unitsFor(meter.kind, t), [meter.kind, t]);
  const { unit, dayUnit, digits } = units;
  const tank = isTankMeter(meter);
  const useTankCounter = meter.kind === 'oil';
  const water = meter.kind === 'water';
  const tankSize = meter.tank_size;
  const tankUnit = tankUnitLabel(meter.tank_unit);
  // Gas tanks also show the size in the other unit, with the density the user gave (or the default).
  const tankEquivalent =
    meter.kind === 'gas' && tankSize != null
      ? {
          value: convertTank(tankSize, meter.tank_unit, meter.tank_density ?? DEFAULT_LPG_DENSITY),
          unit: tankUnitLabel(meter.tank_unit === 'kg' ? 'l' : 'kg'),
          density: meter.tank_density ?? DEFAULT_LPG_DENSITY,
        }
      : null;

  const readingsByMeter = useMemo(() => {
    const groups = new Map();
    for (const reading of readings) {
      if (!groups.has(reading.meter_id)) groups.set(reading.meter_id, []);
      groups.get(reading.meter_id).push(reading);
    }
    return groups;
  }, [readings]);
  const mine = useMemo(() => readingsByMeter.get(meter.id) ?? [], [readingsByMeter, meter.id]);
  const tankRefills = useMemo(() => refills.filter((f) => f.meter_id === meter.id), [refills, meter.id]);
  const tankGauges = useMemo(() => tankLevels.filter((l) => l.meter_id === meter.id), [tankLevels, meter.id]);
  const gardenMeters = useMemo(
    () => (water ? meters.filter((m) => m.sub_of === meter.id) : []),
    [meters, meter.id, water],
  );
  const hasGarden = gardenMeters.length > 0;
  const intervals = useMemo(() => buildIntervals(mine), [mine]);
  const paired = useMemo(
    () => (hasGarden ? pairWater(intervals, gardenMeters.map((m) => readingsByMeter.get(m.id) ?? [])) : intervals),
    [hasGarden, intervals, gardenMeters, readingsByMeter],
  );
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(timer);
  }, []);
  const visible = useMemo(() => filterRange(paired, range.days, now), [paired, range.days, now]);
  const monthly = useMemo(() => monthlyTotals(visible), [visible]);
  const summary = useMemo(() => summarize(mine, intervals), [mine, intervals]);
  const rangeStats = useMemo(() => windowStats(visible, null), [visible]);

  const windows = useMemo(
    () =>
      WINDOWS.map((days) => {
        const recent = filterRange(paired, days, now);
        const s = windowStats(recent, null);
        return {
          days,
          value: s.spanDays > 0 ? s.liters : null,
          perDay: s.perDay,
          sub: hasGarden ? gardenSub(shareSum(recent, 'garden'), t, unit) : undefined,
        };
      }),
    [paired, hasGarden, now, t, unit],
  );

  const rate = useMemo(
    () => (useTankCounter ? windowStats(intervals, RATE_DAYS, now).perDay ?? summary?.avgPerDay ?? null : null),
    [intervals, now, summary, useTankCounter],
  );
  const state = useMemo(
    () => (tank ? tankState(mine, tankRefills, tankSize, tankGauges, useTankCounter) : null),
    [tank, mine, tankRefills, tankSize, tankGauges, useTankCounter],
  );
  const reach = forecast(state, rate, localWallMs(now));
  const levels = useMemo(
    () => (tank ? levelHistory(mine, tankRefills, tankSize, tankGauges, useTankCounter) : []),
    [tank, mine, tankRefills, tankSize, tankGauges, useTankCounter],
  );
  const since = useMemo(() => (tank ? usageSinceRefill(mine, tankRefills) : null), [tank, mine, tankRefills]);

  const last = mine.at(-1);
  const cards = hasGarden
    ? [
        {
          label: t('stat.mainMeter'),
          value: last ? withUnit(last.meter, unit, digits) : 'n/a',
          sub: last ? fmtDateTime(last.read_at) : t('stat.noReading'),
        },
        {
          label: t('stat.house'),
          value: withUnit(shareSum(visible, 'house'), unit, digits),
          sub: `${t(range.label)} · ${t('stat.shared')}`,
        },
        {
          label: t('stat.garden'),
          value: withUnit(shareSum(visible, 'garden'), unit, digits),
          sub: `${t(range.label)} · ${t('stat.shared')}`,
        },
        {
          label: t('stat.perDay'),
          value: withUnit(rangeStats.perDay, dayUnit, digits),
          sub: `${t(range.label)} · ${t('stat.days', { n: fmt(rangeStats.spanDays) })}`,
        },
      ]
    : [
        {
          label: t('stat.meter'),
          value: last ? withUnit(last.meter, unit, digits) : 'n/a',
          sub: last ? fmtDateTime(last.read_at) : t('stat.noReading'),
        },
        {
          label: t('stat.usage'),
          value: withUnit(rangeStats.spanDays > 0 ? rangeStats.liters : null, unit, digits),
          sub: `${t(range.label)} · ${t('stat.days', { n: fmt(rangeStats.spanDays) })}`,
        },
        {
          label: t('stat.perDay'),
          value: withUnit(rangeStats.perDay, dayUnit, digits),
          sub: summary
            ? t('stat.lastPeriodVal', { v: withUnit(summary.lastPerDay, dayUnit, digits) })
            : t('stat.needTwo'),
        },
        useTankCounter
          ? {
              label: t('stat.reach'),
              value: reach ? t('stat.days', { n: fmt(Math.round(reach.daysLeft)) }) : 'n/a',
              sub: reach
                ? t('stat.reachUntil', { date: fmtWallDate(reach.runsOut) })
                : tankSize
                  ? t('stat.reachNoLevel')
                  : t('stat.reachNoSize'),
            }
          : {
              label: t('stat.lastPeriod'),
              value: withUnit(summary?.lastPerDay, dayUnit, digits),
              sub: summary ? fmtDateTime(summary.lastRead) : t('stat.noDataYet'),
            },
      ];

  const charts = useMemo(() => {
    if (tank) return [...meterCharts(visible, monthly, units, t), tankChart(levels, t, tankUnit)];
    if (hasGarden) return waterCharts(visible, monthly, units, t);
    return meterCharts(visible, monthly, units, t);
  }, [tank, hasGarden, visible, monthly, levels, units, t, tankUnit]);

  const meterForm = (
    <MeterForm
      meter={meter}
      gardenMeters={gardenMeters}
      readings={mine}
      unit={unit}
      gaugeUnit={tankUnit}
      onSave={actions.saveMeters}
    />
  );
  const entryTabs = tank
    ? [
        { id: 'reading', label: t('form.reading'), node: meterForm },
        {
          id: 'refill',
          label: t('form.refill'),
          node: <RefillForm unit={tankUnit} meterUnit={unit} onSave={(body) => actions.saveRefill(meter.id, body)} />,
        },
        {
          id: 'gauge',
          label: t('form.gauge'),
          node: <TankLevelForm unit={tankUnit} onSave={(body) => actions.saveTankLevel(meter.id, body)} />,
        },
      ]
    : [{ id: 'reading', label: t('form.reading'), node: meterForm }];

  const ledgerTabs = tank
    ? [
        {
          id: 'readings',
          label: t('ledger.readings'),
          endpoint: 'readings',
          rows: withIntervals(mine, intervals),
          columns: readingColumns(units, [anzeigerColumn(tankUnit)]),
        },
        { id: 'refills', label: t('ledger.refills'), endpoint: 'refills', rows: tankRefills, columns: refillColumns(tankUnit, unit) },
        { id: 'gauge', label: t('ledger.gauge'), endpoint: 'tank-levels', rows: tankGauges, columns: gaugeColumns(tankUnit) },
      ]
    : hasGarden
      ? [
          {
            id: 'readings',
            label: t('ledger.main'),
            endpoint: 'readings',
            rows: withIntervals(mine, intervals),
            columns: readingColumns(units),
          },
          ...gardenMeters.map((gardenMeter) => {
            const rows = readingsByMeter.get(gardenMeter.id) ?? [];
            return {
              id: `garden-${gardenMeter.id}`,
              label: gardenMeters.length === 1 ? t('ledger.garden') : gardenMeter.name,
              endpoint: 'readings',
              rows: withIntervals(rows, buildIntervals(rows)),
              columns: readingColumns(units),
            };
          }),
        ]
      : [
          {
            id: 'readings',
            label: t('ledger.readings'),
            endpoint: 'readings',
            rows: withIntervals(mine, intervals),
            columns: readingColumns(units),
          },
        ];

  return (
    <div className="view">
      <StatCards cards={cards} />
      <WindowCards windows={windows} unit={unit} dayUnit={dayUnit} digits={digits} />

      {tank ? (
        <div className="split">
          <EntryCard tabs={entryTabs} />
          <TankCard
            key={`${meter.id}-${tankSize}`}
            tankSize={tankSize}
            unit={tankUnit}
            equivalent={tankEquivalent}
            state={state}
            reach={reach}
            rate={rate}
            meterUnit={unit}
            unitDay={dayUnit}
            lastRefill={tankRefills.at(-1)}
            sinceRefill={since}
            onSaveTank={(size) => actions.saveTankSize(meter.id, size)}
          />
        </div>
      ) : (
        <EntryCard tabs={entryTabs} />
      )}

      <Suspense>
        <ChartTabs charts={charts} />
      </Suspense>
      <Ledger tabs={ledgerTabs} onDelete={actions.remove} />
    </div>
  );
}
