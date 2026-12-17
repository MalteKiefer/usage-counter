import { useId, useState } from 'react';
import { Area, AreaChart, CartesianGrid, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { useT } from '../i18n.js';
import { fmt, fmtDateTime, formatLocale } from '../lib/format.js';
import { formatObservation } from '../lib/time.js';
import { TrendDetails } from './ChartTabs.jsx';
import Icon from './Icon.jsx';

const axis = { stroke: 'var(--muted)', fontSize: 13, tickLine: false, axisLine: false };
const colors = ['#064df0', '#f1a000', '#19875f'];

function nearest(data, time) {
  let lo = 0;
  let hi = data.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (data[mid].time < time) lo = mid + 1;
    else hi = mid;
  }
  return lo && time - data[lo - 1].time < data[lo].time - time ? lo - 1 : lo;
}

export default function PlaybackChart({ chart, playback, timeZone, meterUnit, children }) {
  const t = useT();
  const plotId = useId();
  const [table, showTable] = useState(false);
  const { data, title, labels, unit, digits } = chart;
  const keys = Object.keys(labels);
  const { index, choose, speed, setSpeed, playing, toggle, pause, reset } = playback;
  const current = data[index];
  const last = data.length - 1;
  const single = last === 0;
  const firstTime = data[0].time;
  const finalTime = data[last].time;
  const domain = single ? [firstTime - 43200000, firstTime + 43200000] : [firstTime, finalTime];
  const ticks = Array.from({ length: Math.min(7, data.length) }, (_, i) =>
    data[Math.round(i * last / Math.max(1, Math.min(6, last)))].time);
  const formatter = new Intl.DateTimeFormat(formatLocale(), { day: '2-digit', month: 'short', timeZone: 'UTC',
    ...(finalTime - firstTime > 31536000000 && { year: '2-digit' }) });
  function dayLabel(row) {
    const start = row.from && formatObservation(row.from, timeZone);
    const end = formatObservation(row.to, timeZone);
    if (!start?.endsWith('00:00') || !end.endsWith('00:00') || row.days > 1.05) return null;
    return formatter.format(new Date(start.slice(0, 10)));
  }
  function tick(time) {
    const row = data[nearest(data, time)];
    if (single) return fmtDateTime(row.to, timeZone);
    const day = dayLabel(row);
    if (day) return day;
    const stamp = formatObservation(row.to, timeZone);
    return finalTime - firstTime < 86400000 ? stamp.slice(11) : formatter.format(new Date(stamp.slice(0, 10)));
  }
  const point = (row) => row.from ? t('trend.period', {
    from: fmtDateTime(row.from, timeZone), to: fmtDateTime(row.to, timeZone),
  }) : fmtDateTime(row.to, timeZone);
  const selectAt = ({ activeTooltipIndex, activeIndex }) => {
    const position = activeTooltipIndex ?? activeIndex;
    if (position != null && data[position]) choose(Number(position));
  };
  return <section className="trend flow-trend" aria-label={title}>
    <header className="trend-heading">
      <h2>{title}</h2>
      <div className="flow-legend">
        {keys.map((key, i) => <span key={key}><i className="trend-swatch" style={{ borderColor: colors[i] }} />{labels[key]}</span>)}
      </div>
      {children}
      <div className="trend-display" role="group" aria-label={t('trend.display')}>
        <button type="button" aria-pressed={!table} onClick={() => showTable(false)}>{t('trend.line')}</button>
        <button type="button" aria-pressed={table} onClick={() => { if (playing) pause(); showTable(true); }}>{t('trend.table')}</button>
      </div>
    </header>
    {table ? <TrendDetails key={chart.id} chart={{ ...chart, keys }} meterUnit={meterUnit} timeZone={timeZone} t={t} /> :
      <>
        <div className="plot-unit">{unit}</div>
        <div className="trend-plot">
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={data} margin={{ left: 0, right: 12, top: 10, bottom: 1 }} title={title}
              onClick={selectAt} onMouseMove={(state, event) => { if (event?.buttons === 1) selectAt(state); }}>
              <defs>
                {keys.map((key, i) => <linearGradient key={key} id={plotId + key} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={colors[i]} stopOpacity={0.14} />
                  <stop offset="100%" stopColor={colors[i]} stopOpacity={0.01} />
                </linearGradient>)}
              </defs>
              <CartesianGrid stroke="var(--border)" strokeDasharray="2 4" vertical={false} />
              <XAxis {...axis} dataKey="time" type="number" domain={domain} ticks={ticks}
                tickFormatter={tick} minTickGap={18} padding={{ left: 22, right: 22 }} />
              <YAxis {...axis} width="auto" domain={[(min) => Math.min(0, min), 'auto']}
                tickFormatter={(value) => fmt(value, digits)} />
              {current && <ReferenceLine x={current.time} stroke="var(--text)" strokeWidth={1.5} />}
              <Tooltip cursor={{ stroke: '#767c89' }} isAnimationActive={false}
                content={({ active, payload }) => {
                  const row = payload?.[0]?.payload;
                  if (!active || !row) return null;
                  return <div className="flow-tooltip">
                    <strong>{dayLabel(row) ?? point(row)}</strong>
                    {keys.map((key, i) => <div key={key}>
                      <i style={{ background: colors[i] }} />{labels[key]}
                      <b>{row[key] == null ? '—' : fmt(row[key], digits) + ' ' + unit}</b>
                    </div>)}
                  </div>;
                }} />
              {keys.map((key, i) => <Area key={key} type="linear" dataKey={key} name={labels[key]}
                fill={'url(#' + plotId + key + ')'} fillOpacity={1}
                stroke={colors[i]} strokeWidth={2.2} dot={data.length < 180 ? { r: 3.8, fill: colors[i], stroke: 'white', strokeWidth: 1.5 } : false}
                activeDot={{ r: 5 }} isAnimationActive={false} connectNulls={false} />)}
            </AreaChart>
          </ResponsiveContainer>
        </div>
        <div className="flow-transport">
          <button type="button" disabled={index === 0} onClick={() => choose(index == null ? last : index - 1)}
            aria-label={t('flow.back')}><Icon name="SkipBack" size={19} /></button>
          <button type="button" className="play" disabled={single} aria-label={t(playing ? 'flow.pause' : 'flow.play')}
            onClick={toggle}><Icon name={playing ? 'Pause' : 'Play'} size={18} /></button>
          <button type="button" disabled={index === last} onClick={() => choose(index == null ? 0 : index + 1)}
            aria-label={t('flow.forward')}><Icon name="SkipForward" size={19} /></button>
          <input type="range" style={{ '--progress': (last && index != null ? 100 * index / last : 0) + '%' }} min="0" max={last} step="1" value={index ?? last} disabled={single}
            aria-label={t('house.time')} aria-valuetext={point(current ?? data[last])}
            onChange={(e) => choose(Number(e.target.value))} />
          <select aria-label={t('flow.speed')} value={speed} onChange={(e) => setSpeed(Number(e.target.value))}>
            {[0.5, 1, 2, 4].map((s) => <option key={s} value={s}>{fmt(s)}×</option>)}
          </select>
        </div>
      </>}
    {current && <div className="flow-selection">
      <span>{point(current)}</span>
      {keys.map((key) => <span key={key}>{labels[key]} <b>{current[key] == null ? '—' : fmt(current[key], digits) + ' ' + unit}</b></span>)}
      <button className="metric-action" type="button" onClick={reset}>{t('flow.whole')}</button>
    </div>}
  </section>;
}
