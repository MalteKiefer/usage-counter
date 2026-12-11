import { useId } from 'react';
import { windowStats } from '../lib/derive.js';
import { fmt, fmtDateTime } from '../lib/format.js';
import { useT } from '../i18n.js';

const quantity = (value, unit, digits) => `${fmt(value, digits)} ${unit}`;

export default function MeterOverview({ meterName, intervals, lastReading, units, hasGarden, range, ranges, onRange }) {
  const t = useT();
  const titleId = useId();
  const { unit, dayUnit, digits } = units;
  const latest = intervals.at(-1);
  const previous = intervals.at(-2);
  const stats = windowStats(intervals, null);
  const difference = previous ? latest.perDay - previous.perDay : null;
  const comparison = difference === null ? null : Math.abs(difference) < 0.5 * 10 ** -digits
    ? t('overview.sameRate')
    : t(difference > 0 ? 'overview.higherRate' : 'overview.lowerRate', {
        value: quantity(Math.abs(difference), dayUnit, digits),
      });
  const split = intervals.reduce((totals, iv) => {
    if (iv.house != null) {
      totals.count++;
      totals.house += iv.house;
      totals.garden += iv.garden;
    }
    return totals;
  }, { count: 0, house: 0, garden: 0 });

  return (
    <section className="card meter-overview" aria-labelledby={titleId}>
      <header className="overview-header">
        <h2 id={titleId}>{meterName}</h2>
        <label className="overview-period">
          {t('app.period')}
          <select value={range.label} onChange={(event) => onRange(ranges.find((item) => item.label === event.target.value))}>
            {ranges.map((item) => <option key={item.label} value={item.label}>{t(item.label)}</option>)}
          </select>
        </label>
      </header>

      <div className="overview-grid">
        <div className="overview-primary">
          <h3>{t('overview.measuredUse')}</h3>
          {latest ? (
            <>
              <p className="overview-total">{quantity(stats.liters, unit, digits)}</p>
              <p className="overview-note">{t('overview.measuredBetween', {
                from: fmtDateTime(intervals[0].from), to: fmtDateTime(latest.to), days: fmt(stats.spanDays, 2),
              })}</p>
            </>
          ) : (
            <p className="overview-note">{t(range.days === null ? 'overview.needTwo' : 'overview.noCompleteInterval')}</p>
          )}
        </div>
        <dl className="overview-metrics">
          <div>
            <dt>{t('overview.dailyAverage')}</dt>
            <dd>{latest ? quantity(stats.perDay, dayUnit, digits) : t('overview.unavailable')}</dd>
          </div>
          <div>
            <dt>{t('overview.lastReading')}</dt>
            <dd>{lastReading ? quantity(lastReading.meter, unit, digits) : t('overview.unavailable')}</dd>
            {lastReading && <dd className="overview-note"><time dateTime={lastReading.read_at}>{fmtDateTime(lastReading.read_at)}</time></dd>}
          </div>
        </dl>
      </div>

      {latest && (
        <div className="overview-latest">
          <div>
            <h3>{t('overview.latestInterval')}</h3>
            <p className="overview-note">{t('overview.intervalDates', { from: fmtDateTime(latest.from), to: fmtDateTime(latest.to) })}</p>
          </div>
          <div>
            <strong>{quantity(latest.perDay, dayUnit, digits)}</strong>
            <p className="overview-note">{comparison ?? t('overview.noComparison')}</p>
          </div>
        </div>
      )}

      {hasGarden && latest && (
        <div className="overview-water">
          <h3>{t('overview.waterSplit')}</h3>
          {split.count > 0 && (
            <dl className="overview-water-values">
              <div><dt>{t('stat.house')}</dt><dd>{quantity(split.house, unit, digits)}</dd></div>
              <div><dt>{t('stat.garden')}</dt><dd>{quantity(split.garden, unit, digits)}</dd></div>
            </dl>
          )}
          <p className="overview-note">{split.count
            ? t('overview.splitCoverage', { count: fmt(split.count, 0), total: fmt(intervals.length, 0) })
            : t('overview.noSplit')}</p>
        </div>
      )}
    </section>
  );
}
