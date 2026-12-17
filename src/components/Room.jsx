import { useState } from 'react';
import { CartesianGrid, Line, LineChart, ReferenceDot, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { useT } from '../i18n.js';
import { fmt, fmtDateTime, fmtShortDate } from '../lib/format.js';
import { chronologyKey } from '../lib/time.js';
import { medium, stockTimeline } from '../lib/house.js';
import { KWH_KINDS, isWoodFuel } from '../lib/meters.js';
import EnergyScene from './EnergyScene.jsx';
import { MotionControl } from './FlowOverview.jsx';

const questions = { oil: 'questionOil', pellets: 'questionPellets', firewood: 'questionLogs' };

const dateAt = (time, zone) => new Date(time).toISOString().slice(0, 16) + (zone ? 'Z' : '');

function History({ points, active, onChange, unit, digits, timeZone, now, stock, energy }) {
  const t = useT();
  const stamp = (value) => dateAt(value, timeZone);
  const delivery = points.findLast((point) => point.delivered > 0);
  const span = points.at(-1).time - points[0].time;
  const labelDelivery = delivery && delivery.time - points[0].time > span * .12 &&
    (now ?? points.at(-1).time) - delivery.time > span * .16;
  const amount = (value) => fmt(value, digits) + ' ' + unit;
  return (
    <>
      <div className="room-chart">
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={points} margin={{ left: 0, top: 28, right: 24, bottom: 0 }}
            onClick={(event) => {
              const index = event.activeTooltipIndex ?? event.activeIndex;
              if (index != null && points[index]) onChange(Number(index));
            }}>
            <CartesianGrid vertical={false} stroke="var(--border)" strokeDasharray="2 5" />
            <XAxis type="number" scale="time" dataKey="time" domain={['dataMin','dataMax']} stroke="var(--muted)"
              minTickGap={30} tickLine={false} fontSize={13}
              tickFormatter={(value) => fmtShortDate(stamp(value), timeZone)} />
            <YAxis domain={stock ? [0, 'auto'] : ['auto', 'auto']} width="auto" fontSize={13} stroke="var(--muted)" axisLine={false} tickLine={false}
              tickFormatter={(value) => amount(value)} />
            <Tooltip labelFormatter={(value) => Number.isFinite(value) ? fmtDateTime(stamp(value), timeZone) : ''}
              contentStyle={{ background: 'var(--surface)', borderColor: 'var(--border)' }}
              formatter={(value) => amount(value)} />
            {labelDelivery && <ReferenceDot x={delivery.time} y={delivery.value} r={4} fill="#99edf4"
              label={{ value: '+' + amount(delivery.delivered), fill: '#defbff', position: 'top', offset: 7 }} />}
            {now && <ReferenceLine x={now} stroke="#fddc77" label={{ value: t('house.current'), fill: '#fddc77', position: 'insideTopLeft' }} />}
            {points[active].time !== now && <ReferenceLine x={points[active].time} stroke={energy ? 'var(--muted)' : '#defbff'} />}
            <Line dataKey="amount" name={t('house.history')} isAnimationActive={false} stroke="var(--accent)"
              strokeWidth={2.5} dot={{ r: 3, fill: 'var(--accent)' }} />
            <Line dataKey="forecast" name={t('house.next')} isAnimationActive={false} stroke="#fce2a3"
              strokeDasharray="5 6" strokeWidth={2.3} dot={false} />
          </LineChart>
        </ResponsiveContainer>
      </div>
      <label className="room-time">
        <span>{t('house.time')}</span>
        <input type="range" min="0" max={points.length - 1} step="1" value={active}
          aria-valuetext={fmtDateTime(stamp(points[active].time), timeZone) + ', ' + amount(points[active].value)}
          onChange={(event) => onChange(Number(event.target.value))} />
        <time>{fmtDateTime(stamp(points[active].time), timeZone)}</time>
      </label>
    </>
  );
}

function readingTimeline(readings, intervals, timeZone, unfiltered) {
  const points = [];
  const first = intervals.length && chronologyKey(intervals[0].from, timeZone);
  for (const row of readings) {
    const time = chronologyKey(row.read_at, timeZone);
    if (unfiltered || (intervals.length && time >= first && time <= intervals.at(-1).end)) {
      points.push({ time, amount: row.meter, value: row.meter, label: 'col.meter' });
    }
  }
  return { points, position: points.length - 1 };
}

export default function Room({ meter, stock, units, period, canRecord, onDetail, onAddEntry, timeZone,
  readings, intervals, meterSelector, range, playback }) {
  const t = useT();
  const [chosen, setChosen] = useState(null);
  const wood = isWoodFuel(meter.kind);
  const kind = medium(meter);
  const symbol = stock?.tankUnit ?? units.unit;
  const digits = stock && !wood ? 1 : units.digits;
  const source = wood ? 'stock' : 'tank';
  const { points, position, hasForecast, currentTime } = stock
    ? stockTimeline(stock, source, timeZone, !range.month)
    : readingTimeline(readings, intervals, timeZone, !range.month && range.days == null);
  const active = chosen != null && points[chosen] ? chosen : position;
  const selected = points[active];
  const value = selected?.value;
  const energy = KWH_KINDS.includes(kind) && kind !== 'power';
  const measured = energy && intervals.find((row) => row.end === selected?.time);
  const flow = measured ? { days: measured.days, [kind]: measured.liters,
    heat: ['heat_output', 'solarthermal'].includes(kind) ? measured.liters : null } : {};
  const percent = stock?.capacity && value != null ? value / stock.capacity * 100 : null;
  const title = hasForecast && questions[kind] ? t('house.' + questions[kind]) : meter.name;
  return (
    <section className="room">
      <div className="room-tools">
        <button type="button" className="room-back" onClick={() => onDetail(null)}>{t('house.back')}</button>
        {meterSelector}
        {canRecord && <button className="ghost" type="button" onClick={() => onAddEntry(stock ? 'gauge' : 'reading')}>
          {t(!stock ? 'house.reading' : wood ? 'house.check' : 'house.level')}
        </button>}
      </div>
      <h1>{title}</h1>
      <div className="room-visual">
        <div className="room-value">
          <strong>{value == null ? '—' : fmt(value, digits) + ' ' + symbol}</strong>
          <span>{t(selected?.label ?? 'overview.noMeasurements')}</span>
          {selected && <time>{fmtDateTime(dateAt(selected.time, timeZone), timeZone)}</time>}
          {active !== position && <button className="metric-action" type="button" onClick={() => setChosen(null)}>
            {t(range.month || !currentTime ? 'house.snapshot' : 'house.return')}
          </button>}
          {percent != null && <span>{t('house.unit', { value: fmt(percent) + ' %', size: fmt(stock.capacity, digits), unit: symbol })}</span>}
          {active === position && hasForecast && <p>{t(stock.reach.daysLeft < 1 ? 'tank.lessThanDay'
            : stock.reach.daysLeft < 1.5 ? 'tank.oneDay' : 'house.until',
          { days: fmt(stock.reach.daysLeft, 0), rate: fmt(stock.rate, digits) + ' ' + units.dayUnit })}</p>}
          {canRecord && stock && <button type="button" className="ghost" onClick={() => onAddEntry('refill')}>{t('house.fuel')}</button>}
          {meter.kind === 'oil' && <a href="#costs">{t('house.suggest')}</a>}
        </div>
        <div className="room-image" style={{ '--percent': Math.min(100, Math.max(0, percent)) + '%' }}>
          {energy ? <>
            <EnergyScene meters={[meter]} values={flow} paused={playback.paused} />
            {measured && <MotionControl playback={playback} />}
          </> : <img alt="" src={'/scenes/room-' + kind + '.webp'} fetchPriority="high" />}
          {percent != null && kind === 'oil' && <img className="oil-fill" alt="" src="/scenes/room-oil.webp" />}
          {percent != null && <div className={`room-indicator indicator-${kind}`} aria-hidden="true">
            <span>{fmt(percent)} %</span>
          </div>}
        </div>
      </div>
      {wood && <small className="room-caption">{t('house.schema')}</small>}
      {wood && percent > 100 && <p className="banner">{t('stock.excess')}</p>}
      <div className="room-tools">
        <h2>{t(hasForecast ? 'house.levelHistory' : stock ? 'stock.history' : 'house.history')}</h2>
        {!range.month && stock?.rate > 0 && <span>{fmt(stock.rate, digits)} {units.dayUnit}</span>}
        {hasForecast && <span>{t('house.expected', { date: stock.reachDate })}</span>}
        {period}
      </div>
      {points.length > 1 && <History points={points} active={active} onChange={setChosen}
        now={currentTime} energy={energy} stock={!!stock} unit={symbol} digits={digits} timeZone={timeZone} />}
      {!points.length && <p className="muted">{t(stock && !stock.state ? wood ? 'stock.needs' : 'tank.needs' : 'overview.noCompleteInterval')}</p>}
    </section>
  );
}
