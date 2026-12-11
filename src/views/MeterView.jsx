import { lazy, Suspense, useEffect, useId, useMemo, useState } from 'react';
import EntryCard from '../components/EntryCard.jsx';
import Ledger from '../components/Ledger.jsx';
import MeterForm from '../components/MeterForm.jsx';
import RefillForm from '../components/RefillForm.jsx';
import MeterOverview from '../components/MeterOverview.jsx';
import TankCard from '../components/TankCard.jsx';
import TankLevelForm from '../components/TankLevelForm.jsx';
import { DAY_MS, buildIntervals, localWallMs, measuredIntervals, wallMs, windowStats } from '../lib/derive.js';
import { fmt, fmtDateTime, fmtMoney, fmtWallDate } from '../lib/format.js';
import { forecast, levelHistory, tankState, usageSinceRefill } from '../lib/tank.js';
import { tankUnitLabel, unitsFor } from '../lib/units.js';
import { convertTank, DEFAULT_LPG_DENSITY, isTankMeter } from '../lib/meters.js';
import { pairWater } from '../lib/water.js';
import { useT } from '../i18n.js';
import './Dashboard.css';

const RATE_DAYS = 90;
const ChartTabs = lazy(() => import('../components/ChartTabs.jsx'));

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
export default function MeterView({
  meter, meters, readings, refills, tankLevels, range, ranges, onRange, actions,
  page = 'overview', objectName, onPage, meterSelector,
}) {
  const t = useT();
  const headingId = useId();
  const units = unitsFor(meter.kind, t);
  const { unit, dayUnit } = units;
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
  const nowWall = localWallMs(now);
  const visible = useMemo(() => measuredIntervals(paired, range.days, nowWall), [paired, range.days, nowWall]);
  const rate = useMemo(
    () => (useTankCounter ? windowStats(intervals, RATE_DAYS, now).perDay ?? windowStats(intervals, null).perDay : null),
    [intervals, now, useTankCounter],
  );
  const state = useMemo(
    () => (tank ? tankState(mine, tankRefills, tankSize, tankGauges, useTankCounter) : null),
    [tank, mine, tankRefills, tankSize, tankGauges, useTankCounter],
  );
  const reach = forecast(state, rate, nowWall);
  const levels = useMemo(
    () => (tank ? levelHistory(mine, tankRefills, tankSize, tankGauges, useTankCounter) : []),
    [tank, mine, tankRefills, tankSize, tankGauges, useTankCounter],
  );
  const since = useMemo(() => (tank ? usageSinceRefill(mine, tankRefills) : null), [tank, mine, tankRefills]);

  const visibleLevels = useMemo(() => {
    if (range.days === null) return levels;
    const start = nowWall - range.days * DAY_MS;
    return levels.filter(({ t }) => {
      const time = wallMs(t);
      return time >= start && time <= nowWall;
    });
  }, [levels, range.days, nowWall]);

  if (page === 'overview') {
    const tankStatus = tank && (
      <section>
        <h2>{t('trend.tank')}</h2>
        {state
          ? <>
              <p className="dashboard-detail-value">{fmt(state.level)} {tankUnit}</p>
              <p className="dashboard-note">{t('tank.approx', { date: fmtDateTime(state.asOf) })}</p>
            </>
          : <p className="dashboard-note">{t('tank.needs')}</p>}
        {reach && <p className="dashboard-note">{t('tank.reach', {
          date: fmtWallDate(reach.runsOut),
          days: fmt(Math.round(reach.daysLeft)),
          rate: `${fmt(rate)} ${dayUnit}`,
        })}</p>}
      </section>
    );
    return (
      <div className="dashboard">
        <MeterOverview
          meterName={meter.name}
          meterKind={meter.kind}
          objectName={objectName}
          intervals={visible}
          lastReading={mine.at(-1)}
          units={units}
          hasGarden={hasGarden}
          range={range}
          ranges={ranges}
          onRange={onRange}
          onAddReading={() => onPage('meters')}
          meterSelector={meterSelector}
          tankStatus={tankStatus}
        >
          <Suspense fallback={<p className="muted" role="status">{t('app.loading')}</p>}>
            <ChartTabs intervals={visible} levels={visibleLevels} units={units} tankUnit={tankUnit} hasGarden={hasGarden} tank={tank} />
          </Suspense>
        </MeterOverview>
      </div>
    );
  }

  const pageHeader = (
    <header className="dashboard-page-header">
      <p className="dashboard-context">{objectName} <span aria-hidden="true">/</span> {meter.name}</p>
      <div className="dashboard-page-title">
        <h1 id={headingId}>{t(page === 'history' ? 'ledger.title' : 'dashboard.metersTitle')}</h1>
        {meterSelector}
      </div>
    </header>
  );

  if (page === 'history') {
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
      <div className="dashboard">
        {pageHeader}
        <Ledger tabs={ledgerTabs} onDelete={actions.remove} headingId={headingId} />
      </div>
    );
  }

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

  return (
    <div className="dashboard">
      {pageHeader}
      {tank ? (
        <div className="dashboard-entry-split">
          <EntryCard tabs={entryTabs} />
          <TankCard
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
        <div className="dashboard-entry-form"><EntryCard tabs={entryTabs} /></div>
      )}
    </div>
  );
}
