import { lazy, Suspense } from 'react';
import { useT } from '../i18n.js';
import { fmt, fmtDateTime, fmtMoney, fmtWallDate, formatLocale } from '../lib/format.js';
import { MIN_WATER_RATE_DAYS } from '../lib/water.js';
import { estimateGasCost, priceDate } from '../lib/energyCosts.js';
import { gardenBreakdown, medium } from '../lib/house.js';
import { isWoodFuel } from '../lib/meters.js';
import Icon from './Icon.jsx';
import PlanHeader from './PlanHeader.jsx';

const Room = lazy(() => import('./Room.jsx'));
const quantity = (value, unit, digits) => `${fmt(value, digits)}\u00a0${unit}`;

const monthName = (month) => new Intl.DateTimeFormat(formatLocale(), {
  month: 'long', year: 'numeric', timeZone: 'UTC',
}).format(new Date(month + '-01'));

function Period({ range, ranges, months, onRange }) {
  const t = useT();
  const options = new Set(months);
  if (range.month) options.add(range.month);
  return (
    <select aria-label={t('app.period')} value={range.month || range.label} onChange={(event) => {
      const value = event.target.value;
      onRange(ranges.find((item) => item.label === value) ?? { month: value, days: null });
    }}>
      {ranges.map((item) => <option key={item.label} value={item.label}>{t(item.label)}</option>)}
      {options.size > 0 && <optgroup label={t('house.month')}>
        {[...options].map((month) => <option key={month} value={month}>{monthName(month)}</option>)}
      </optgroup>}
    </select>
  );
}

function Measurement({ label, value, note }) {
  return <div><dt>{label}</dt><dd>{value}</dd>{note && <dd className="dashboard-note">{note}</dd>}</div>;
}

export default function MeterOverview({
  meter, meters, gardenMeters, readingsByMeter, onSelectMeter, detail, onDetail, onAddEntry, estimatedUsage,
  stock, intervals, stats, readingCount, lastReading, units, hasGarden, range, ranges, months, onRange, onAddReading,
  meterSelector, tankStatus, energyCosts, timeZone, canRecord, onReviewWater, onHistory, children,
}) {
  const t = useT();
  const { unit, dayUnit, digits } = units;
  const volume = (value) => meter.kind === 'water' ? fmt(value, 3, 3) + '\u00a0' + unit : quantity(value, unit, digits);
  const last = intervals.at(-1);
  const previous = intervals.at(-2);
  const wood = isWoodFuel(meter.kind);
  const short = meter.kind === 'water' && stats.spanDays < MIN_WATER_RATE_DAYS;
  const timestamp = (value) => fmtDateTime(value, timeZone);
  const branches = hasGarden ? gardenBreakdown(intervals, gardenMeters, readingsByMeter, timeZone) : [];
  const split = hasGarden && last && intervals.every((iv) => iv.house != null);
  const garden = split ? intervals.reduce((sum, iv) => sum + iv.garden, 0) : null;
  const gas = medium(meter) === 'gas' && meter.gasTariff && estimateGasCost(intervals, meter.gasTariff, timeZone);
  const difference = last?.perDay != null && previous?.perDay != null ? last.perDay - previous.perDay : null;
  const coverage = last && t('overview.intervalDates', { from: timestamp(intervals[0].from), to: timestamp(last.to) });
  const closing = range.month && stock?.levels.findLast(({ level }) => level != null);
  const current = range.month ? closing && { ...closing, asOf: closing.t } : stock?.projection ?? stock?.state;
  const lastValue = range.month || range.days ? readingsByMeter.get(meter.id)?.findLast((row) => row.read_at === last?.to) : lastReading;
  const read = canRecord && <button type="button" className="primary" onClick={wood ? () => onAddEntry('gauge') : onAddReading}>
    <Icon name="Plus" size={15} />{t(wood ? 'house.check' : 'dashboard.addReading')}
  </button>;
  const period = <Period {...{ range, ranges, months, onRange }} />;
  const heading = <header className="plan-title">
    <h1>{meter.name}</h1>
    <div className="plan-actions">{meterSelector}{period}
      {canRecord && stock && <button type="button" className="ghost" onClick={() => onAddEntry('refill')}>{t('house.fuel')}</button>}
      {read}
    </div>
  </header>;

  return (
    <>
      {onReviewWater && <div className="banner" role="status">
        <p>{t('water.reviewHistory')}</p>
        <button type="button" className="ghost" onClick={onReviewWater}>{t('water.reviewOpen')}</button>
      </div>}
      {detail ? (
        <Suspense fallback={<p role="status">{t('app.loading')}</p>}>
          <Room key={meter.id + '-' + (range.month || range.label)}
            {...{ meter, stock, units, period, canRecord, onDetail, onAddEntry, timeZone, meterSelector }}
            range={range} readings={readingsByMeter.get(meter.id) ?? []} intervals={intervals} />
        </Suspense>
      ) : (
        <>
          {heading}
          <PlanHeader key={meter.id} {...{ meter, meters, onSelectMeter, onDetail, branches, timeZone }} stock={stock && { current, tankUnit: stock.tankUnit }} />
        </>
      )}
      <section className="results">
        <div className="result-heading">
          <h2>{range.month ? t('house.monthly', { month: monthName(range.month) }) : t(detail ? 'house.table' : 'house.flow')}</h2>
          {coverage && <p>{coverage}</p>}
          <button type="button" className="metric-action" onClick={onHistory}>{t('ledger.title')}</button>
        </div>
        {estimatedUsage && <p className="dashboard-note">{t('stock.derivedUsage')}</p>}
        {last ? (
          <dl className={'measurements' + (hasGarden ? ' subtraction' : '')}>
            <Measurement label={t(hasGarden ? 'house.main' : 'overview.measuredUse')}
              value={volume(stats.liters)}
              note={short ? t('water.noDailyRate') : quantity(stats.perDay, dayUnit, digits)} />
            {hasGarden ? <>
              <Measurement label={t('house.gardenTotal')} value={split ? volume(garden) : '—'} />
              <Measurement label={t('house.house')} value={split ? volume(Math.max(0, stats.liters - garden)) : '—'} />
            </> : gas && !gas.partial ? <>
              <Measurement label={t('house.gasUse')} value={quantity(gas.kWh, 'kWh', 1)}
                note={t('energy.gasCalculation', { consumption: fmt(gas.kWh, 1), base: fmtMoney(gas.baseCost, 'EUR') })} />
              <Measurement label={t('house.cost')} value={fmtMoney(gas.cost, 'EUR')}
                note={t('house.source', { date: fmtWallDate(priceDate(meter.gasTariff.validFrom)) })} />
            </> : <>
              <Measurement label={t('overview.latestInterval')} value={last.rateSuppressed
                ? quantity(last.liters, unit, digits) : quantity(last.perDay, dayUnit, digits)}
                note={difference == null ? null : Math.abs(difference) < 0.5 * 10 ** -digits
                  ? t('overview.sameRate') : t(difference > 0 ? 'overview.higherRate' : 'overview.lowerRate', {
                    value: quantity(Math.abs(difference), dayUnit, digits),
                  })} />
              {current ? <Measurement label={t(`${wood ? 'stock' : 'tank'}.source.${!range.month && stock.projection ? 'estimated' : current.source}`)}
                value={quantity(current.level, stock.tankUnit, digits)} note={timestamp(current.asOf)} />
                : lastValue && <Measurement label={t('overview.lastReading')} value={quantity(lastValue.meter, unit, 3)}
                  note={timestamp(lastValue.read_at)} />}
            </>}
          </dl>
        ) : <div className="empty">
          {t(!canRecord ? 'overview.noMeasurements' : wood && !current ? 'stock.needs' : readingCount === 0 && !current
            ? 'overview.firstReading' : readingCount === 1 && !current ? 'overview.secondReading' : 'overview.noCompleteInterval')}
          {(range.month || range.days) && <button className="metric-action" type="button"
            onClick={() => onRange(ranges.at(-1))}>{t('overview.showAll')}</button>}
        </div>}
        {hasGarden && last && !split && <p className="banner">{t('house.incomplete')}</p>}
      </section>
      {children && <div className="dashboard-analysis">{children}</div>}
      {(tankStatus || energyCosts) && <div className="dashboard-planning" id="costs">
        {tankStatus}{energyCosts}
      </div>}
    </>
  );
}
