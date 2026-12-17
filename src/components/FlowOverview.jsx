import { lazy, Suspense, useMemo, useState } from 'react';
import { useT } from '../i18n.js';
import { formatObservation } from '../lib/time.js';
import { fmt, fmtDateTime } from '../lib/format.js';
import { balance, balanceMeters, energySeries, summarizeEnergy } from '../lib/energyFlow.js';
import { usePlayback } from '../lib/usePlayback.js';
import EnergyBalance from './EnergyBalance.jsx';
import EnergyScene from './EnergyScene.jsx';
import FlowToolbar from './FlowToolbar.jsx';
import Icon from './Icon.jsx';

const PlaybackChart = lazy(() => import('./PlaybackChart.jsx'));

function chartFor(intervals, heat, unit, t) {
  const data = intervals.map(({ end, from, to, values, days }) => {
    const totals = balance(values);
    const point = { time: end, from, to, days };
    for (const [key, value] of Object.entries(totals)) {
      if (value != null) point[key] = value / days;
    }
    return point;
  });
  const series = heat
    ? [['heat_output','flow.pump'], ['solarthermal','kind.solarthermal'], ['heatpump','house.heatpump']]
    : [['total','col.usage'], ['pv','flow.generation'], ['power','col.import'], ['feedin','col.export'], ['heatpump','house.heatpump']];
  const labels = {};
  for (const [key, name] of series) {
    if (key === 'power' && labels.total) continue;
    if (data.some((row) => row[key] != null)) labels[key] = t(name);
    if (!heat && labels.total && labels.pv) break;
    if (Object.keys(labels).length === 3) break;
  }
  return { id: 'energy', data, labels, unit, title: t(heat ? 'flow.heatTitle' : 'flow.electricTitle'), digits: 2 };
}

export function MotionControl({ playback }) {
  const t = useT();
  const caption = t(playback.paused ? 'flow.resumeMotion' : 'flow.stopMotion');
  return <button type="button" className="motion-switch" aria-label={caption} title={caption} onClick={playback.toggleMotion}>
    <Icon name={playback.paused ? 'Play' : 'Pause'} size={15} />
  </button>;
}

export default function FlowOverview(props) {
  const { meters, readingsByMeter, range, flowView, timeZone, nowWall, canManage, onTariffs,
    onDetail, onAddReading, canRecord, onRange, ranges } = props;
  const t = useT();
  const [picked, setPicked] = useState(null);
  const sources = useMemo(() => balanceMeters(meters, flowView), [meters, flowView]);
  const intervals = useMemo(() => energySeries(sources, readingsByMeter, range, nowWall, timeZone),
    [sources, readingsByMeter, range, nowWall, timeZone]);
  const months = useMemo(() => {
    const dates = new Set();
    for (const meter of sources) {
      const rows = readingsByMeter.get(meter.id) ?? [];
      for (let i = 0; i < rows.length - 1; i++) dates.add(formatObservation(rows[i].read_at, timeZone).slice(0, 7));
    }
    return [...dates];
  }, [sources, readingsByMeter, timeZone]);
  const playback = usePlayback(intervals.length);
  const active = intervals[playback.index];
  const values = useMemo(() => summarizeEnergy(active ? [active] : intervals, sources, timeZone),
    [active, intervals, sources, timeZone]);
  const heat = flowView === 'heat' || (flowView === 'energy' &&
    sources.some(({ kind }) => ['solarthermal', 'heat_output'].includes(kind)) &&
    !sources.some(({ kind }) => ['power', 'pv', 'feedin'].includes(kind)));
  const chart = useMemo(() => chartFor(intervals, heat, 'kWh/' + t('unit.day'), t), [intervals, heat, t]);
  const from = active?.from ?? intervals[0]?.from;
  const to = active?.to ?? intervals.at(-1)?.to;
  const caption = from && t('trend.period', { from: fmtDateTime(from, timeZone), to: fmtDateTime(to, timeZone) });
  function pick(kind) {
    const matching = meters.filter((item) => item.kind === kind);
    if (matching.length === 1) onDetail(matching[0].id);
    else setPicked(kind === picked ? null : kind);
  }
  return <>
    <FlowToolbar {...props} months={months}>
      {canRecord && <button className="primary" type="button" onClick={() => onAddReading(sources[0].id)}>
        <Icon name="Plus" size={17} />{t('dashboard.addReading')}
      </button>}
    </FlowToolbar>
    <div className="flow-layout">
      <div className="flow-stage">
        <EnergyScene meters={sources} values={values} speed={playback.speed} paused={playback.paused} onPick={pick} />
        <MotionControl playback={playback} />
        {picked && <div className="device-picker">
          {meters.filter((item) => item.kind === picked).map((item) =>
            <button type="button" key={item.id} onClick={() => onDetail(item.id)}>{item.name}</button>)}
          <button type="button" onClick={() => setPicked(null)}>{t('flow.close')}</button>
        </div>}
      </div>
      <EnergyBalance {...{ values, flowView, canManage, onTariffs, caption }} meters={sources} onPick={pick} />
    </div>
    {intervals.length ? <>
      <Suspense fallback={<p role="status">{t('app.loading')}</p>}>
        <PlaybackChart {...{ chart, playback, timeZone }} meterUnit="kWh" />
      </Suspense>
      <p className="flow-hint">{t('flow.intervalHint')}</p>
    </> : <div className="empty">
      {t('flow.noShared')}
      {(range.month || range.days) && <button className="metric-action" type="button"
        onClick={() => onRange(ranges.at(-1))}>{t('overview.showAll')}</button>}
      {sources.map((m) => <button key={m.id} className="metric-action" type="button" onClick={() => props.onSelectMeter(m.id)}>
        {m.name} <span>({fmt(readingsByMeter.get(m.id)?.length ?? 0, 0)})</span>
      </button>)}
    </div>}
  </>;
}
