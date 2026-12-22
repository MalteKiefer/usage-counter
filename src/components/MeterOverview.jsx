import { lazy, Suspense, useState } from 'react';
import { useT } from '../i18n.js';
import { fmt, fmtDateTime } from '../lib/format.js';
import { chronologyKey } from '../lib/time.js';
import { MIN_WATER_RATE_DAYS } from '../lib/water.js';
import { gardenBreakdown } from '../lib/house.js';
import { isWoodFuel, flowLabel, KWH_KINDS } from '../lib/meters.js';
import { tankTrend, usageTrend } from '../lib/charts.js';
import { windowStats } from '../lib/derive.js';
import { usePlayback } from '../lib/usePlayback.js';
import { MotionControl } from './FlowOverview.jsx';
import FlowToolbar, { MonthPicker } from './FlowToolbar.jsx';
import Icon from './Icon.jsx';
import PlanHeader from './PlanHeader.jsx';

const PlaybackChart = lazy(() => import('./PlaybackChart.jsx'));
const Room = lazy(() => import('./Room.jsx'));

export default function MeterOverview(props) {
  const { meter, stock, intervals, hasGarden, units, timeZone, detail } = props;
  const t = useT();
  const levels = tankTrend(stock?.levels ?? [], timeZone);
  const hasLevels = levels.some(({ level }) => level != null);
  const [mode, setMode] = useState(!intervals.length && hasLevels ? 'tank' : 'usage');
  const tank = mode === 'tank' && hasLevels;
  const split = mode === 'split' && hasGarden;
  const label = flowLabel(meter.kind);
  const chart = {
    id: tank ? 'tank' : split ? 'split' : 'usage',
    title: tank ? t(isWoodFuel(meter.kind) ? 'stock.history' : 'trend.tankTitle') : t('flow.perDay', { name: t(label) }),
    data: tank ? levels : usageTrend(intervals),
    labels: tank ? { level: t(isWoodFuel(meter.kind) ? 'stock.title' : 'trend.tank') }
      : split ? { house: t('trend.house'), garden: t('trend.garden') } : { total: t(label) },
    unit: tank ? stock.tankUnit : units.dayUnit,
    digits: tank && !isWoodFuel(meter.kind) ? 1 : units.digits,
    wood: isWoodFuel(meter.kind),
  };
  const playback = usePlayback(chart.data.length);
  const selection = chart.data[playback.index];
  const shown = !tank && selection ? [intervals[playback.index]] : intervals;
  return <MeterSheet {...props} {...{ chart, playback, selection, shown }}>
    {!detail && chart.data.length > 0 && <Suspense fallback={<p role="status">{t('app.loading')}</p>}>
      <PlaybackChart {...{ chart, playback, timeZone }} meterUnit={units.unit}>
        {(hasGarden || (hasLevels && intervals.length > 0)) &&
          <select className="flow-chart-mode" value={chart.id} aria-label={t('trend.choice')}
            onChange={(e) => { playback.reset(); setMode(e.target.value); }}>
            <option value="usage">{t(label)}</option>
            {hasGarden && <option value="split">{t('trend.split')}</option>}
            {hasLevels && <option value="tank">{t(chart.wood ? 'stock.title' : 'trend.tank')}</option>}
          </select>}
      </PlaybackChart>
    </Suspense>}
    {props.children}
  </MeterSheet>;
}

function MeterSheet({
  meter, meters, gardenMeters, readingsByMeter, onSelectMeter, detail, onDetail, onAddEntry, estimatedUsage,
  stock, shown, selection, chart, playback, readingCount, lastReading, units, hasGarden, range, ranges, months,
  onRange, onAddReading, meterSelector, tankStatus, renderCosts, timeZone, canRecord, onReviewWater, onHistory,
  onFlow, children, intervals,
}) {
  const t = useT();
  const stats = windowStats(shown, null);
  const wood = isWoodFuel(meter.kind);
  const last = shown.at(-1);
  const water = meter.kind === 'water';
  const unit = units.unit;
  const volume = (v) => v == null ? '—' : fmt(v, units.digits, water ? 3 : 0) + ' ' + unit;
  const short = water && stats.spanDays < MIN_WATER_RATE_DAYS;
  const rate = short ? null : stats.perDay;
  const split = hasGarden && last && shown.every((iv) => iv.house != null);
  const garden = split ? shown.reduce((sum, iv) => sum + iv.garden, 0) : null;
  const house = split ? Math.max(0, stats.liters - garden) : null;
  const branches = hasGarden ? gardenBreakdown(shown, gardenMeters, readingsByMeter, timeZone)
    : meter.sub_of != null ? meters.filter((m) => m.sub_of === meter.sub_of)
      .map((m) => ({ meter: m, amount: m.id === meter.id && last ? stats.liters : null })) : [];
  const houseRate = meter.sub_of != null ? null : !hasGarden ? rate : rate && house != null ? house / stats.spanDays : null;
  const at = selection?.time;
  const observed = stock?.levels.findLast(({ t: stamp, level }) =>
    level != null && (at == null || chronologyKey(stamp, timeZone) <= at));
  const current = at != null || range.month ? observed && { ...observed, asOf: observed.t } : stock?.projection ?? stock?.state;
  const latest = last ? readingsByMeter.get(meter.id)?.findLast((r) => r.read_at === last.to)
    : !range.month && !range.days ? lastReading : null;
  const daily = (v) => fmt(v, units.digits) + ' ' + units.dayUnit;
  const prev = intervals[intervals.indexOf(last) - 1];
  const delta = last?.perDay != null && prev?.perDay != null ? last.perDay - prev.perDay : null;
  const kWh = KWH_KINDS.includes(meter.kind);
  const energy = last && kWh ? { [meter.kind]: stats.liters, days: stats.spanDays,
    heat: ['solarthermal', 'heat_output'].includes(meter.kind) ? stats.liters : null } : {};
  const actions = { meters, meter, onFlow, onSelectMeter, months, range, ranges, onRange };
  const period = <MonthPicker {...{ months, range, ranges, onRange }} />;
  return <>
    {onReviewWater && <div className="banner" role="status">
      <p>{t('water.reviewHistory')}</p>
      <button type="button" className="ghost" onClick={onReviewWater}>{t('water.reviewOpen')}</button>
    </div>}
    {detail ? <Suspense fallback={<p role="status">{t('app.loading')}</p>}>
      <Room {...{ meter, stock, units, period, canRecord, onDetail, onAddEntry, timeZone, meterSelector }}
        range={range} playback={playback} readings={readingsByMeter.get(meter.id) ?? []} intervals={intervals} />
    </Suspense> : <FlowToolbar {...actions}>
      {canRecord && stock && <button type="button" className="ghost" onClick={() => onAddEntry('refill')}>{t('house.fuel')}</button>}
      {canRecord && <button type="button" className="primary" onClick={wood ? () => onAddEntry('gauge') : onAddReading}>
        <Icon name="Plus" size={16} />{t(wood ? 'house.check' : 'dashboard.addReading')}
      </button>}
    </FlowToolbar>}
    <div className={detail ? 'flow-detail' : 'flow-layout'}>
      {!detail && <div className="flow-stage">
        <PlanHeader {...{ meter, meters, onSelectMeter, onDetail, branches, timeZone, rate, houseRate, energy }}
          speed={playback.speed} paused={playback.paused} stock={stock && { ...stock, current }} />
        <MotionControl playback={playback} />
      </div>}
      <section className="balance">
        <div className="result-heading">
          <h2>{meter.name}</h2>
          <button type="button" className="metric-action" onClick={onHistory}>{t('ledger.title')}</button>
        </div>
        {last && <p className="balance-caption">{t('trend.period', {
          from: fmtDateTime(shown[0].from, timeZone), to: fmtDateTime(last.to, timeZone),
        })}</p>}
        {estimatedUsage && <p className="dashboard-note">{t('stock.derivedUsage')}</p>}
        {last ? <div className="balance-block">
          <div className="balance-row balance-total"><span>{t(hasGarden ? 'house.main' : flowLabel(meter.kind))}</span>
            <strong>{volume(stats.liters)}</strong></div>
          <div className="balance-row"><span>{t('overview.dailyAverage')}</span>
            <strong>{short ? t('water.noDailyRate') : daily(rate)}</strong></div>
          {hasGarden && <>
            <div className="balance-row"><span>{t('house.house')}</span><strong>{volume(house)}</strong></div>
            <div className="balance-row"><span>{t('house.gardenTotal')}</span><strong>{volume(garden)}</strong></div>
            {branches.map(({ meter: m, amount }) => <button key={m.id} type="button" className="balance-row branch-value"
              onClick={() => onSelectMeter(m.id)}><span>{m.name}</span><strong>{volume(amount)}</strong></button>)}
          </>}
          {!hasGarden && last.perDay != null && <div className="balance-row"><span>{t('overview.latestInterval')}</span>
            <strong>{daily(last.perDay)}</strong></div>}
          {!hasGarden && delta != null && <p className="balance-caption">{t(Math.abs(delta) < 0.5 * 10 ** -units.digits
            ? 'overview.sameRate' : delta > 0 ? 'overview.higherRate' : 'overview.lowerRate', { value: daily(Math.abs(delta)) })}</p>}
          {latest && !stock && <div className="balance-row"><span>{t('overview.lastReading')}</span>
            <strong>{fmt(latest.meter, 3)} {unit}</strong></div>}
        </div> : <div className="empty">
          {t(!canRecord ? 'overview.noMeasurements' : wood && !current ? 'stock.needs' : readingCount === 0 && !current
            ? 'overview.firstReading' : readingCount === 1 && !current ? 'overview.secondReading' : 'overview.noCompleteInterval')}
          {(range.month || range.days) && <button className="metric-action" type="button"
            onClick={() => onRange(ranges.at(-1))}>{t('overview.showAll')}</button>}
        </div>}
        {current && <div className="balance-block">
          <div className="balance-row"><span>{t(wood ? 'stock.title' : 'trend.tank')}</span>
            <strong>{fmt(current.level, units.digits)} {stock.tankUnit}</strong></div>
          <p className="balance-caption">{t((wood ? 'stock.source.' : 'tank.source.') + (current.source ?? 'estimated'))}
            {' · '}{fmtDateTime(current.asOf, timeZone)}</p>
        </div>}
        {last?.rateSuppressed && <p className="balance-caption">{t('water.rateExplanation')}</p>}
        {hasGarden && last && !split && <p className="banner">{t('house.incomplete')}</p>}
        {!detail && kWh && meter.kind !== 'power' &&
          <button type="button" className="metric-action" onClick={() => onDetail(meter.id)}>{t('house.open')}</button>}
      </section>
    </div>
    {children}
    {!detail && chart.data.length > 0 && <p className="flow-hint">{t('flow.intervalHint')}</p>}
    <div className="dashboard-planning" id="costs">{tankStatus}{renderCosts(shown)}</div>
  </>;
}
