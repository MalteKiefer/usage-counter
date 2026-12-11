import { useId, useMemo, useState } from 'react';
import { CartesianGrid, Dot, Line, LineChart, Rectangle, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { tankTrend, trendTicks, usageTrend } from '../lib/charts.js';
import { fmt, fmtDateTime, fmtShortDate } from '../lib/format.js';
import { formatObservation } from '../lib/time.js';
import { useT } from '../i18n.js';
import './ChartTabs.css';

const axis = { stroke: 'var(--muted)', fontSize: 12, tickLine: false, axisLine: false };
const seriesLabels = { total: 'trend.total', house: 'trend.house', garden: 'trend.garden', level: 'trend.tank' };
const seriesColors = { total: 'var(--accent)', house: 'var(--accent)', garden: '#8b5500', level: '#235579' };
const HALF_DAY_MS = 43_200_000;
const ROWS_PER_PAGE = 10;

const tankSources = ['measured', 'refill', 'estimated'];

function formatPoint(point, timeZone, t) {
  const end = fmtDateTime(point.to, timeZone);
  return point.from ? t('trend.period', { from: fmtDateTime(point.from, timeZone), to: end }) : end;
}

function TankDot({ cx, cy, payload }) {
  if (cx == null || cy == null || payload?.level == null) return null;
  const color = seriesColors.level;
  if (payload.source === 'refill') return <Rectangle x={cx - 3} y={cy - 3} width={6} height={6} fill={color} />;
  return <Dot cx={cx} cy={cy} r={3.3} stroke={color} strokeWidth={1.5} fill={payload.source === 'estimated' ? 'var(--surface)' : color} />;
}

export default function ChartTabs({ intervals, levels, units, tankUnit, hasGarden, tank, timeZone }) {
  const t = useT();
  const headingId = useId();
  const descriptionId = useId();
  const [active, setActive] = useState('usage');
  const [view, setView] = useState('line');
  const usage = useMemo(() => usageTrend(intervals), [intervals]);
  const tankLevels = useMemo(() => tankTrend(levels, timeZone), [levels, timeZone]);
  const choices = [
    { id: 'usage', label: 'trend.total', data: usage, keys: ['total'], unit: units.dayUnit, digits: units.digits, hint: 'trend.usageHelp' },
  ];
  if (hasGarden) choices.push({
    id: 'split', label: 'trend.split', data: usage, keys: ['house', 'garden'], unit: units.dayUnit, digits: units.digits, hint: 'trend.splitHelp',
  });
  if (tank) choices.push({
    id: 'tank', label: 'trend.tank', data: tankLevels, keys: ['level'], unit: tankUnit, digits: 1, hint: 'trend.tankHelp',
  });
  const selected = choices.find(({ id }) => id === active) ?? choices[0];
  const hasData = selected.data.some((row) => selected.keys.some((key) => row[key] != null));

  return (
    <section className="trend" aria-labelledby={headingId}>
      <header className="trend-heading">
        <h2 id={headingId}>{t(selected.id === 'tank' ? 'trend.tankTitle' : 'trend.title')}</h2>
        <div className="trend-display" role="group" aria-label={t('trend.display')}>
          <button type="button" aria-pressed={view === 'line'} onClick={() => setView('line')}>{t('trend.line')}</button>
          <button type="button" aria-pressed={view === 'table'} onClick={() => setView('table')}>{t('trend.table')}</button>
        </div>
      </header>
      <div className="trend-description">
        {choices.length > 1 && (
          <label className="trend-series-control">
            {t('trend.choice')}
            <select value={selected.id} onChange={(event) => setActive(event.target.value)}>
              {choices.map(({ id, label }) => <option key={id} value={id}>{t(label)}</option>)}
            </select>
          </label>
        )}
        <p className="muted small" id={descriptionId}>{t(view === 'line' ? selected.hint
          : selected.id === 'tank' ? 'trend.tankTableHelp' : 'trend.usageTableHelp')}</p>
        {selected.data.some((row) => row.rateSuppressed) && <p className="muted small">{t('water.rateExplanation')}</p>}
      </div>

      {view === 'line' && (
        hasData ? (
          <>
            {selected.keys.length > 1 ? (
              <ul className="trend-legend" aria-label={t('trend.series')}>
                {selected.keys.map((key) => (
                  <li key={key}>
                    <span className={`trend-swatch trend-swatch-${key}`} style={{ borderColor: seriesColors[key] }} aria-hidden="true" />
                    {t(seriesLabels[key])} <span className="muted">({selected.unit})</span>
                  </li>
                ))}
              </ul>
            ) : selected.id === 'tank' ? (
              <ul className="trend-legend" aria-label={t('trend.source')}>
                {tankSources.filter((source) => selected.data.some((row) => row.source === source && row.level != null)).map((source) => (
                  <li key={source}>
                    <span className={`trend-marker trend-marker-${source}`} aria-hidden="true" />
                    {t(`tank.source.${source}`)}
                  </li>
                ))}
              </ul>
            ) : <p className="trend-unit">{selected.unit}</p>}
            <div className="trend-plot">
              <TrendPlot chart={selected} describedBy={descriptionId} timeZone={timeZone} t={t} />
            </div>
          </>
        ) : <p className="empty">{t('trend.empty')}</p>
      )}
      {view === 'table' && (
        selected.data.length > 0
          ? <TrendDetails key={selected.id} chart={selected} meterUnit={units.unit} timeZone={timeZone} t={t} />
          : <p className="empty">{t('trend.emptyTable')}</p>
      )}
    </section>
  );
}

function TrendPlot({ chart, describedBy, timeZone, t }) {
  const { data } = chart;
  const first = data[0];
  const last = data.at(-1);
  const singleTime = first.time === last.time;
  const firstWall = formatObservation(first.to, timeZone);
  const lastWall = formatObservation(last.to, timeZone);
  const sameDay = firstWall.slice(0, 10) === lastWall.slice(0, 10);
  const oneYear = firstWall.slice(0, 4) === lastWall.slice(0, 4);
  const domain = singleTime ? [first.time - HALF_DAY_MS, first.time + HALF_DAY_MS] : [first.time, last.time];
  const pointByTime = new Map(data.map((row) => [row.time, row]));
  const xLabel = (time) => {
    const point = pointByTime.get(Number(time));
    if (!point) return '';
    if (singleTime) return fmtDateTime(point.to, timeZone);
    const wall = formatObservation(point.to, timeZone);
    if (sameDay) return wall.slice(11);
    return oneYear ? fmtShortDate(point.to, timeZone) : wall.slice(0, 10);
  };

  return (
    <ResponsiveContainer width="100%" height="100%">
      <LineChart
        data={data}
        margin={{ top: 8, right: 12, bottom: 4, left: 0 }}
        title={t(chart.label)}
        aria-describedby={describedBy}
      >
        <CartesianGrid stroke="var(--border)" vertical={false} />
        <XAxis
          {...axis}
          dataKey="time"
          type="number"
          scale="linear"
          domain={domain}
          ticks={trendTicks(data)}
          tickFormatter={xLabel}
          minTickGap={20}
          padding={{ left: 12, right: 12 }}
        />
        <YAxis
          {...axis}
          width="auto"
          domain={[(min) => Math.min(0, min), 'auto']}
          tickFormatter={(value) => fmt(value, chart.digits)}
        />
        <Tooltip
          contentStyle={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 8 }}
          labelStyle={{ color: 'var(--text)', whiteSpace: 'normal' }}
          labelFormatter={(value) => {
            const point = pointByTime.get(Number(value));
            if (!point) return '';
            const label = formatPoint(point, timeZone, t);
            return point.source ? `${label} · ${t(`tank.source.${point.source}`)}` : label;
          }}
          formatter={(value, name) => [`${fmt(value, chart.digits)} ${chart.unit}`, name]}
        />
        {chart.keys.map((key) => (
          <Line
            key={key}
            dataKey={key}
            name={t(seriesLabels[key])}
            stroke={seriesColors[key]}
            strokeWidth={2}
            strokeDasharray={key === 'garden' ? '6 4' : undefined}
            type="linear"
            dot={key === 'level' ? <TankDot /> : { r: 2.5, strokeWidth: 0, fill: seriesColors[key] }}
            activeDot={{ r: 4, fill: seriesColors[key] }}
            connectNulls={false}
            isAnimationActive={false}
          />
        ))}
      </LineChart>
    </ResponsiveContainer>
  );
}

function TrendDetails({ chart, meterUnit, timeZone, t }) {
  const [page, setPage] = useState(0);
  const pages = Math.ceil(chart.data.length / ROWS_PER_PAGE);
  const currentPage = Math.min(page, pages - 1);
  const end = chart.data.length - currentPage * ROWS_PER_PAGE;
  const rows = chart.data.slice(Math.max(0, end - ROWS_PER_PAGE), end).reverse();

  return (
    <div className="trend-details">
      <div className="table-wrap" role="region" aria-label={t('trend.values')} tabIndex={0}>
        <table aria-label={t('trend.values')}>
          <thead>
            <tr>
              <th scope="col">{t(chart.id === 'tank' ? 'col.date' : 'trend.interval')}</th>
              {chart.id !== 'tank' && (
                <>
                  <th scope="col" className="num">{t('trend.duration')}</th>
                  <th scope="col" className="num">{t('trend.measuredTotal')} ({meterUnit})</th>
                </>
              )}
              {chart.keys.map((key) => (
                <th scope="col" className="num" key={key}>{t(seriesLabels[key])} ({chart.unit})</th>
              ))}
              {chart.id === 'tank' && <th scope="col">{t('trend.source')}</th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.time}>
                <th scope="row">{formatPoint(row, timeZone, t)}</th>
                {chart.id !== 'tank' && (
                  <>
                    <td className="num">{row.rateSuppressed
                      ? t('water.durationMinutes', { n: fmt(row.days * 24 * 60, 0) }) : fmt(row.days, 3)}</td>
                    <td className="num">{fmt(row.amount, chart.digits)}</td>
                  </>
                )}
                {chart.keys.map((key) => (
                  <td className="num" key={key}>{row[key] == null ? t('trend.missing') : fmt(row[key], chart.digits)}</td>
                ))}
                {chart.id === 'tank' && <td>{row.level == null ? '—' : t(`tank.source.${row.source}`)}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {pages > 1 && (
        <div className="trend-pagination">
          <button type="button" className="ghost" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>
            {t('trend.newer')}
          </button>
          <span role="status" className="muted small">{t('trend.page', { page: currentPage + 1, pages })}</span>
          <button type="button" className="ghost" disabled={currentPage + 1 === pages} onClick={() => setPage(currentPage + 1)}>
            {t('trend.older')}
          </button>
        </div>
      )}
    </div>
  );
}
