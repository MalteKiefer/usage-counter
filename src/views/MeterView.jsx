import { lazy, Suspense, useEffect, useId, useMemo, useState } from 'react';
import EntryCard from '../components/EntryCard.jsx';
import EnergyCosts from '../components/EnergyCosts.jsx';
import Ledger from '../components/Ledger.jsx';
import MeterForm from '../components/MeterForm.jsx';
import RefillForm from '../components/RefillForm.jsx';
import MeterOverview from '../components/MeterOverview.jsx';
import TankCard from '../components/TankCard.jsx';
import TankLevelForm from '../components/TankLevelForm.jsx';
import TankLevelSummary from '../components/TankLevelSummary.jsx';
import { DAY_MS, buildIntervals, localWallMs, measuredIntervals, wallMs, windowStats } from '../lib/derive.js';
import { availableOilLitres, lastOilPrice } from '../lib/energyCosts.js';
import { fmt, fmtDateTime, fmtMoney, fmtWallDate } from '../lib/format.js';
import { forecast, gaugePoints, levelHistory, projectTankLevel, tankState, usageSinceRefill } from '../lib/tank.js';
import { tankUnitLabel, unitsFor } from '../lib/units.js';
import { convertTank, DEFAULT_LPG_DENSITY, isTankMeter, supportsUtilityTariff } from '../lib/meters.js';
import { buildWaterIntervals, pairWater, possibleWaterScale } from '../lib/water.js';
import { chronologyKey, formatObservation } from '../lib/time.js';
import { useT } from '../i18n.js';
import './Dashboard.css';

const RATE_DAYS = 90;
const ChartTabs = lazy(() => import('../components/ChartTabs.jsx'));

const withIntervals = (rows, intervals) => {
  const byId = new Map(intervals.map((iv) => [iv.id, iv]));
  return rows.map((r) => ({ ...r, iv: byId.get(r.id) ?? null }));
};

function readingColumns(units, timeZone, extra = []) {
  const { unit, digits } = units;
  return [
    { key: 'date', label: 'col.date', value: (r) => chronologyKey(r.read_at, timeZone), render: (r) => fmtDateTime(r.read_at, timeZone) },
    { key: 'meter', label: 'col.meter', num: true, value: (r) => r.meter, render: (r) => `${fmt(r.meter, 3)} ${unit}` },
    ...extra,
    { key: 'usage', label: 'col.usage', num: true, value: (r) => r.iv?.liters, render: (r) => (r.iv ? `${fmt(r.iv.liters, digits)} ${unit}` : '—') },
    { key: 'days', label: 'col.days', num: true, value: (r) => r.iv?.days, render: (r, t) => r.iv?.rateSuppressed
      ? t('water.durationMinutes', { n: fmt(r.iv.days * 24 * 60, 0) }) : r.iv ? fmt(r.iv.days) : '—' },
    { key: 'perDay', label: 'col.perDay', num: true, value: (r) => r.iv?.rateSuppressed ? null : r.iv?.perDay,
      render: (r, t) => r.iv?.rateSuppressed ? t('water.noDailyRate') : r.iv ? fmt(r.iv.perDay, digits) : '—' },
    { key: 'note', label: 'col.note', muted: true, value: (r) => r.note, render: (r) => r.note },
  ];
}

// Tank values are shown in the unit of the tank: litres for oil, litres or kilograms for gas.
const anzeigerColumn = (tankUnit) => ({
  key: 'gauge',
  label: 'col.gauge',
  num: true,
  value: (r) => r.tank_level,
  render: (r) => (r.tank_level != null ? `ca. ${fmt(r.tank_level)} ${tankUnit}` : '—'),
});

function priceColumn(key, label, amount) {
  const currency = (r) => r.currency ?? 'EUR';
  return {
    key,
    label,
    num: true,
    value: (r) => r.total_eur == null ? null : { currency: currency(r), amount: amount(r) },
    compare: (left, right, collator) => collator.compare(left.currency, right.currency) || left.amount - right.amount,
    render: (r) => r.total_eur == null ? '—' : fmtMoney(amount(r), currency(r)),
    text: (r) => r.total_eur == null ? '—' : `${fmtMoney(amount(r), currency(r))} ${currency(r)}`,
  };
}

const refillColumns = (tankUnit, meterUnit, tankSize, timeZone) => [
  { key: 'date', label: 'col.date', value: (r) => chronologyKey(r.filled_at, timeZone), render: (r) => fmtDateTime(r.filled_at, timeZone) },
  { key: 'meter', label: 'col.meter', num: true, value: (r) => r.meter, render: (r) => (r.meter != null ? `${fmt(r.meter, 3)} ${meterUnit}` : '—') },
  { key: 'amount', label: 'col.amount', num: true, value: (r) => r.liters, render: (r) => `${fmt(r.liters)} ${tankUnit}` },
  priceColumn('price', 'col.price', (r) => r.total_eur),
  priceColumn('ppl', 'col.pricePerLiter', (r) => r.total_eur / r.liters),
  {
    key: 'levelAfter',
    label: 'col.levelAfter',
    num: true,
    value: (r) => r.level_after ?? tankSize,
    render: (r, t) => (r.level_after != null ? `${fmt(r.level_after)} ${tankUnit}` : t('ledger.full')),
  },
  { key: 'note', label: 'col.note', muted: true, value: (r) => r.note, render: (r) => r.note },
];

const gaugeColumns = (tankUnit, timeZone) => [
  { key: 'date', label: 'col.date', value: (r) => chronologyKey(r.read_at, timeZone), render: (r) => fmtDateTime(r.read_at, timeZone) },
  { key: 'level', label: 'col.level', num: true, value: (r) => r.level, render: (r) => `ca. ${fmt(r.level)} ${tankUnit}` },
  { key: 'note', label: 'col.note', muted: true, value: (r) => r.note, render: (r) => r.note },
];

function MeterList({ meters, meter, onSelectMeter, readingsByMeter, timeZone }) {
  const t = useT();
  return (
    <ul className="meter-registers" aria-label={t('overview.lastReading')}>
      {meters.map((item) => {
        const last = readingsByMeter.get(item.id)?.at(-1);
        const kind = t(`kind.${item.kind}`);
        const metadata = [kind !== item.name && kind, item.serial].filter(Boolean).join(' · ');
        const summary = <>
          <span className="meter-register-name">{item.name}</span>
          {metadata && <span className="meter-register-info">{metadata}</span>}
          {last ? <>
            <strong>{fmt(last.meter, 3)} {unitsFor(item.kind, t).unit}</strong>
            <time dateTime={last.read_at}>{fmtDateTime(last.read_at, timeZone)}</time>
          </> : <span className="meter-register-info">{t('dashboard.noReadings')}</span>}
        </>;
        return (
          <li key={item.id}>
            {meters.length > 1
              ? <button type="button" className="meter-register" aria-pressed={meter.id === item.id}
                  onClick={() => onSelectMeter(item.id)}>{summary}</button>
              : <div className="meter-register">{summary}</div>}
          </li>
        );
      })}
    </ul>
  );
}

// One meter of the selected object. Its readings, charts and forms; a tank belongs to its meter.
export default function MeterView({
  meter, meters, readings, refills, tankLevels, range, ranges, onRange, actions,
  page = 'overview', objectName, onPage, meterSelector, onSelectMeter, timeZone, currency, canRecord = true, canManage = true,
}) {
  const t = useT();
  const headingId = useId();
  const units = unitsFor(meter.kind, t);
  const { unit, dayUnit } = units;
  const tank = isTankMeter(meter);
  const useTankCounter = meter.kind === 'oil';
  const naturalGas = meter.kind === 'gas' && !tank;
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
  const waterNeedsReview = water && mine.some((reading, index) =>
    possibleWaterScale(reading.meter, mine[index - 1]?.meter) !== null);
  const intervals = useMemo(() => water ? buildWaterIntervals(mine, timeZone) : buildIntervals(mine, timeZone), [mine, timeZone, water]);
  const paired = useMemo(
    () => (hasGarden ? pairWater(intervals, gardenMeters.map((m) => readingsByMeter.get(m.id) ?? []), timeZone) : intervals),
    [hasGarden, intervals, gardenMeters, readingsByMeter, timeZone],
  );
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    if (page === 'history') return undefined;
    const timer = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(timer);
  }, [page]);
  const nowWall = timeZone ? now.getTime() : localWallMs(now);
  const visible = useMemo(() => measuredIntervals(paired, range.days, nowWall, timeZone), [paired, range.days, nowWall, timeZone]);
  const stats = useMemo(() => windowStats(visible, null), [visible]);
  const rate = useMemo(
    () => (useTankCounter ? windowStats(intervals, RATE_DAYS, now, timeZone).perDay ?? windowStats(intervals, null).perDay : null),
    [intervals, now, useTankCounter, timeZone],
  );
  const state = useMemo(
    () => (tank ? tankState(mine, tankRefills, tankSize, tankGauges, useTankCounter, timeZone) : null),
    [tank, mine, tankRefills, tankSize, tankGauges, useTankCounter, timeZone],
  );
  const measured = useMemo(
    () => (tank ? gaugePoints(mine, tankGauges, timeZone, false).at(-1) : null),
    [tank, mine, tankGauges, timeZone],
  );
  const projection = projectTankLevel(state, rate, nowWall, timeZone, useTankCounter);
  const reach = forecast(state, rate, nowWall, timeZone);
  const reachDate = reach && fmtWallDate(timeZone
    ? wallMs(formatObservation(new Date(reach.runsOut).toISOString().slice(0, 16) + 'Z', timeZone))
    : reach.runsOut);
  const levels = useMemo(
    () => (tank ? levelHistory(mine, tankRefills, tankSize, tankGauges, useTankCounter, timeZone) : []),
    [tank, mine, tankRefills, tankSize, tankGauges, useTankCounter, timeZone],
  );
  const since = useMemo(() => (tank ? usageSinceRefill(mine, tankRefills, timeZone) : null), [tank, mine, tankRefills, timeZone]);

  const visibleLevels = useMemo(() => {
    if (range.days === null) return levels;
    const start = nowWall - range.days * DAY_MS;
    return levels.filter(({ t }) => {
      const time = chronologyKey(t, timeZone);
      return time >= start && time <= nowWall;
    });
  }, [levels, range.days, nowWall, timeZone]);

  if (page === 'overview') {
    const tankStatus = tank && (
      <section className="dashboard-tank">
        <h2>{t('trend.tank')}</h2>
        <TankLevelSummary
          state={state}
          projection={projection}
          measured={measured}
          rate={`${fmt(rate)} ${dayUnit}`}
          tankSize={tankSize}
          unit={tankUnit}
          timeZone={timeZone}
          reach={reach}
          reachDate={reachDate}
        />
      </section>
    );
    return (
      <div className="dashboard">
        <MeterOverview
          meterName={meter.name}
          meterKind={meter.kind}
          objectName={objectName}
          intervals={visible}
          stats={stats}
          readingCount={mine.length}
          lastReading={mine.at(-1)}
          units={units}
          hasGarden={hasGarden}
          range={range}
          ranges={ranges}
          onRange={onRange}
          onAddReading={() => onPage('meters')}
          onHistory={() => onPage('history')}
          onReviewWater={waterNeedsReview ? () => onPage('history') : undefined}
          meterSelector={meterSelector}
          tankStatus={tankStatus}
          energyCosts={(useTankCounter || naturalGas || supportsUtilityTariff(meter)) && <EnergyCosts
            key={meter.id}
            meter={meter}
            intervals={visible}
            hasGarden={hasGarden}
            unit={unit}
            timeZone={timeZone}
            canManage={canManage}
            onTariffs={() => onPage('settings-energy')}
            lastPrice={useTankCounter ? lastOilPrice(tankRefills) : null}
            suggestedLitres={availableOilLitres(tankSize, projection?.level ?? state?.level)}
          />}
          canRecord={canRecord}
          timeZone={timeZone}
        >
          {(visible.length > 0 || visibleLevels.some(({ level }) => level != null)) && <Suspense key={meter.id} fallback={<p className="muted" role="status">{t('app.loading')}</p>}>
            <ChartTabs intervals={visible} levels={visibleLevels} units={units} tankUnit={tankUnit}
              hasGarden={hasGarden} tank={tank} timeZone={timeZone} average={stats.perDay} />
          </Suspense>}
        </MeterOverview>
      </div>
    );
  }

  const pageHeader = (
    <header className="dashboard-page-header">
      <p className="dashboard-context">{objectName}{page === 'history' && <> <span aria-hidden="true">/</span> {meter.name}</>}</p>
      <div className="dashboard-page-title">
        <h1 id={headingId}>{t(page === 'history' ? 'ledger.title' : 'dashboard.metersTitle')}</h1>
        {page === 'history' ? meterSelector : canManage && (
          <button type="button" className="ghost" onClick={() => onPage('settings-meters')}>{t('meter.manage')}</button>
        )}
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
            columns: readingColumns(units, timeZone, [anzeigerColumn(tankUnit)]),
          },
          { id: 'refills', label: t('ledger.refills'), endpoint: 'refills', rows: tankRefills, columns: refillColumns(tankUnit, unit, tankSize, timeZone) },
          { id: 'gauge', label: t('ledger.gauge'), endpoint: 'tank-levels', rows: tankGauges, columns: gaugeColumns(tankUnit, timeZone) },
        ]
      : hasGarden
        ? [
            {
              id: 'readings',
              label: t('ledger.main'),
              endpoint: 'readings',
              rows: withIntervals(mine, intervals),
              columns: readingColumns(units, timeZone),
            },
            ...gardenMeters.map((gardenMeter) => {
              const rows = readingsByMeter.get(gardenMeter.id) ?? [];
              return {
                id: `garden-${gardenMeter.id}`,
                label: gardenMeters.length === 1 ? t('ledger.garden') : gardenMeter.name,
                endpoint: 'readings',
                rows: withIntervals(rows, buildWaterIntervals(rows, timeZone)),
                columns: readingColumns(units, timeZone),
              };
            }),
          ]
        : [
            {
              id: 'readings',
              label: t('ledger.readings'),
              endpoint: 'readings',
              rows: withIntervals(mine, intervals),
              columns: readingColumns(units, timeZone),
            },
          ];

    return (
      <div className="dashboard">
        {pageHeader}
        {waterNeedsReview && <p className="banner" role="status">{t('water.reviewHistory')}</p>}
        <Ledger
          key={meter.id}
          tabs={ledgerTabs}
          onDelete={canManage ? actions.remove : undefined}
          onCorrectReading={canRecord ? actions.correctReading : undefined}
          headingId={headingId}
          timeZone={timeZone}
        />
      </div>
    );
  }

  const meterForm = (
    <MeterForm
      meter={meter}
      gardenMeters={gardenMeters}
      readings={mine}
      readingsByMeter={readingsByMeter}
      timeZone={timeZone}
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
          node: <RefillForm unit={tankUnit} meterUnit={unit} timeZone={timeZone} defaultCurrency={currency} onSave={(body) => actions.saveRefill(meter.id, body)} />,
        },
        {
          id: 'gauge',
          label: t('form.gauge'),
          node: <TankLevelForm unit={tankUnit} timeZone={timeZone} onSave={(body) => actions.saveTankLevel(meter.id, body)} />,
        },
      ]
    : [{ id: 'reading', label: t('form.reading'), node: meterForm }];

  return (
    <div className="dashboard dashboard-meters">
      {pageHeader}
      <MeterList meters={meters} meter={meter} onSelectMeter={onSelectMeter} readingsByMeter={readingsByMeter} timeZone={timeZone} />
      {tank ? (
        <div key={meter.id} className={canRecord ? 'dashboard-entry-split' : 'dashboard-entry-form'}>
          {canRecord && <EntryCard tabs={entryTabs} meterName={meter.name} />}
          <TankCard
            tankSize={tankSize}
            unit={tankUnit}
            equivalent={tankEquivalent}
            state={state}
            projection={projection}
            measured={measured}
            reach={reach}
            rate={rate}
            meterUnit={unit}
            unitDay={dayUnit}
            lastRefill={tankRefills.at(-1)}
            sinceRefill={since}
            timeZone={timeZone}
            reachDate={reachDate}
            onSaveTank={canManage ? (size) => actions.saveTankSize(meter.id, size) : undefined}
          />
        </div>
      ) : canRecord ? (
        <div className="dashboard-entry-form"><EntryCard key={meter.id} tabs={entryTabs} meterName={meter.name} /></div>
      ) : <p className="muted">{t('form.readOnly')}</p>}
    </div>
  );
}
