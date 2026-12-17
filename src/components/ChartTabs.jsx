import { useId, useMemo, useState } from 'react';
import { CartesianGrid, Dot, Line, LineChart, Rectangle, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { flowLabel, KWH_KINDS } from '../lib/meters.js';
import { tankTrend, trendTicks, usageTrend } from '../lib/charts.js';
import { fmt, fmtDateTime, fmtShortDate } from '../lib/format.js';
import { formatObservation } from '../lib/time.js';
import { useT } from '../i18n.js';
import { SortHeader, TableTools, useDataTable } from './DataTable.jsx';
import './ChartTabs.css';

const axis = { stroke: 'var(--muted)', fontSize: 12, tickLine: false, axisLine: false };
const seriesLabels = { total: 'trend.total', house: 'trend.house', garden: 'trend.garden', level: 'trend.tank' };
const seriesColors = { total: 'var(--accent)', house: 'var(--accent)', garden: 'var(--flame)', level: 'var(--level-line, #235579)' };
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

export default function ChartTabs({ intervals, levels, units, tankUnit, hasGarden, tank, wood, timeZone, average, kind }) {
  const t = useT();
  const headingId = useId();
  const descriptionId = useId();
  const [active, setActive] = useState(() => tank && !intervals.length && levels.some(({ level }) => level != null)
    ? 'tank' : 'usage');
  const [view, setView] = useState('line');
  const usage = useMemo(() => usageTrend(intervals), [intervals]);
  const tankLevels = useMemo(() => tankTrend(levels, timeZone), [levels, timeZone]);
  const flow = KWH_KINDS.includes(kind) ? t('flow.perDay', { name: t(flowLabel(kind)) }) : null;
  const choices = [
    { id: 'usage', label: 'trend.total', data: usage, keys: ['total'], unit: units.dayUnit, digits: units.digits, hint: flow ? 'flow.intervalHelp' : 'trend.usageHelp',
      labels: flow ? { total: flow } : null },
  ];
  if (hasGarden) choices.push({
    id: 'split', label: 'trend.split', data: usage, keys: ['house', 'garden'], unit: units.dayUnit, digits: units.digits, hint: 'trend.splitHelp',
  });
  if (tank) choices.push({
    id: 'tank', label: wood ? 'stock.title' : 'trend.tank', wood, data: tankLevels, keys: ['level'], unit: tankUnit, digits: wood ? units.digits : 1, hint: wood ? 'stock.chartHelp' : 'trend.tankHelp',
  });
  const selected = choices.find(({ id }) => id === active) ?? choices[0];
  const hasData = selected.data.some((row) => selected.keys.some((key) => row[key] != null));
  const mean = active === 'usage' && usage.length > 1 && !usage.some((row) => row.rateSuppressed) ? average : null;

  return (
    <section className="trend" aria-labelledby={headingId}>
      <header className="trend-heading">
        <h2 id={headingId}>{flow ?? t(selected.id === 'tank' ? wood ? 'stock.history' : 'trend.tankTitle' : 'trend.title')}</h2>
        <div className="trend-display" role="group" aria-label={t('trend.display')}>
          <button type="button" aria-pressed={view === 'line'} onClick={() => setView('line')}>{t('trend.line')}</button>
          <button type="button" aria-pressed={view === 'table'} onClick={() => setView('table')}>{t('trend.table')}</button>
        </div>
      </header>
      {choices.length > 1 && (
        <div className="trend-series-control" role="group" aria-label={t('trend.choice')}>
          {choices.map(({ id, label }) => <button key={id} type="button" aria-pressed={selected.id === id}
            onClick={() => setActive(id)}>{t(label)}</button>)}
        </div>
      )}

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
                    {t(`${wood ? "stock" : "tank"}.source.${source}`)}
                  </li>
                ))}
              </ul>
            ) : <div className="trend-unit">
              <span>{selected.unit}</span>
              {mean != null && <span><span className="trend-swatch trend-swatch-mean" aria-hidden="true" />
                {t('overview.dailyAverage')} · {fmt(mean, units.digits)} {selected.unit}
              </span>}
            </div>}
            <div className="trend-plot">
              <TrendPlot chart={selected} mean={mean} describedBy={descriptionId} timeZone={timeZone} t={t} />
            </div>
          </>
        ) : <p className="empty">{t('trend.empty')}</p>
      )}
      <div className="trend-description">
        <p className="muted small" id={descriptionId}>{t(view === 'line' ? selected.hint
          : selected.id === 'tank' ? wood ? 'stock.tableHelp' : 'trend.tankTableHelp' : 'trend.usageTableHelp')}</p>
        {selected.data.some((row) => row.rateSuppressed) && <p className="muted small">{t('water.rateExplanation')}</p>}
      </div>
      {view === 'table' && (
        selected.data.length > 0
          ? <TrendDetails key={selected.id} chart={selected} meterUnit={units.unit} timeZone={timeZone} t={t} />
          : <p className="empty">{t('trend.emptyTable')}</p>
      )}
    </section>
  );
}

function TrendPlot({ chart, mean, describedBy, timeZone, t }) {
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
        title={chart.labels?.total ?? t(chart.label)}
        aria-describedby={describedBy}
      >
        <CartesianGrid stroke="var(--border)" strokeDasharray="2 4" vertical={false} />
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
        {mean != null && <ReferenceLine y={mean} stroke="var(--flame)" strokeDasharray="6 4" strokeWidth={1.5} />}
        <Tooltip
          contentStyle={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 8,
            maxWidth: 'min(16rem, 60vw)', whiteSpace: 'normal', fontSize: '0.85rem' }}
          labelStyle={{ color: 'var(--text)', whiteSpace: 'normal' }}
          labelFormatter={(value) => {
            const point = pointByTime.get(Number(value));
            if (!point) return '';
            const label = formatPoint(point, timeZone, t);
            return point.source ? `${label} · ${t(`${chart.wood ? 'stock' : 'tank'}.source.${point.source}`)}` : label;
          }}
          formatter={(value, name) => [`${fmt(value, chart.digits)} ${chart.unit}`, name]}
        />
        {chart.keys.map((key) => (
          <Line
            key={key}
            dataKey={key}
            name={chart.labels?.[key] ?? t(chart.wood ? 'stock.title' : seriesLabels[key])}
            stroke={seriesColors[key]}
            strokeWidth={2.5}
            strokeDasharray={key === 'garden' ? '6 4' : undefined}
            type="linear"
            dot={key === 'level' ? <TankDot /> : { r: 3.6, strokeWidth: 1.6, stroke: 'var(--surface)', fill: seriesColors[key] }}
            activeDot={{ r: 4, fill: seriesColors[key] }}
            connectNulls={false}
            isAnimationActive={false}
          />
        ))}
      </LineChart>
    </ResponsiveContainer>
  );
}

export function TrendDetails({ chart, meterUnit, timeZone, t }) {
  const [page, setPage] = useState(0);
  const tank = chart.id === 'tank';
  const columns = [{
    key: 'date',
    label: t(tank ? 'col.date' : 'trend.interval'),
    value: (row) => row.time,
    text: (row) => formatPoint(row, timeZone, t),
  }];
  if (!tank) columns.push(
    {
      key: 'days',
      label: t('trend.duration'),
      num: true,
      value: (row) => row.days,
      text: (row) => row.rateSuppressed
        ? t('water.durationMinutes', { n: fmt(row.days * 24 * 60, 0) }) : fmt(row.days, 3),
    },
  );
  if (!tank && chart.id !== 'energy') columns.push(
    {
      key: 'amount',
      label: `${t('trend.measuredTotal')} (${meterUnit})`,
      num: true,
      value: (row) => row.amount,
      text: (row) => fmt(row.amount, chart.digits),
    },
  );
  for (const key of chart.keys) columns.push({
    key,
    label: `${chart.labels?.[key] ?? t(chart.wood ? 'stock.title' : seriesLabels[key])} (${chart.unit})`,
    num: true,
    value: (row) => row[key],
    text: (row) => row[key] == null ? t('trend.missing') : fmt(row[key], chart.digits),
  });
  if (tank) {
    const source = (row) => row.level == null ? null : t(`${chart.wood ? 'stock' : 'tank'}.source.${row.source}`);
    columns.push({ key: 'source', label: t('trend.source'), value: source, text: (row) => source(row) ?? '—' });
  }

  const table = useDataTable(chart.data, columns, {
    initialSort: { key: 'date', direction: 'desc' },
    onChange: () => setPage(0),
  });
  const pages = Math.ceil(table.rows.length / ROWS_PER_PAGE);
  const currentPage = Math.max(0, Math.min(page, pages - 1));
  const start = currentPage * ROWS_PER_PAGE;
  const rows = table.rows.slice(start, start + ROWS_PER_PAGE);

  return (
    <div className="trend-details">
      <TableTools table={table} />
      <div className="table-wrap" role="region" aria-label={t('trend.values')} tabIndex={0}>
        <table aria-label={t('trend.values')}>
          <thead>
            <tr>
              {columns.map((column) => <SortHeader key={column.key} table={table} column={column} className={column.num ? 'num' : undefined} />)}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.time}>
                <th scope="row">{columns[0].text(row)}</th>
                {columns.slice(1).map((column) => (
                  <td key={column.key} className={column.num ? 'num' : undefined}>{column.text(row)}</td>
                ))}
              </tr>
            ))}
            {rows.length === 0 && <tr><td colSpan={columns.length} className="muted">{t('table.noResults')}</td></tr>}
          </tbody>
        </table>
      </div>
      {pages > 1 && (
        <div className="trend-pagination">
          <button type="button" className="ghost" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>
            {t('table.previousPage')}
          </button>
          <span role="status" className="muted small">{t('trend.page', { page: currentPage + 1, pages })}</span>
          <button type="button" className="ghost" disabled={currentPage + 1 === pages} onClick={() => setPage(currentPage + 1)}>
            {t('table.nextPage')}
          </button>
        </div>
      )}
    </div>
  );
}
