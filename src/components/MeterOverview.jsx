import { windowStats } from '../lib/derive.js';
import { MIN_WATER_RATE_DAYS } from '../lib/water.js';
import { fmt, fmtDateTime } from '../lib/format.js';
import { useT } from '../i18n.js';

const quantity = (value, unit, digits) => `${fmt(value, digits)} ${unit}`;

export default function MeterOverview({
  meterName, meterKind, objectName, intervals, readingCount, lastReading, units, hasGarden, range, ranges, onRange, onAddReading,
  meterSelector, tankStatus, energyCosts, timeZone, canRecord, onReviewWater, children,
}) {
  const t = useT();
  const { unit, dayUnit, digits } = units;
  const latest = intervals.at(-1);
  const previous = intervals.at(-2);
  const stats = windowStats(intervals, null);
  const shortWindow = meterKind === 'water' && stats.spanDays < MIN_WATER_RATE_DAYS;
  const difference = latest?.perDay != null && previous?.perDay != null ? latest.perDay - previous.perDay : null;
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
  const showDetails = Boolean(latest);
  const hasInterval = Boolean(latest);
  const showingWindow = range.days !== null;
  const measuredDays = fmt(stats.spanDays, stats.spanDays < 1 ? 3 : 1);
  const coverage = hasInterval && showingWindow
    ? t('overview.windowCoverage', { measured: measuredDays, days: fmt(range.days, 0) })
    : null;
  const emptyMessage = readingCount === 0 ? 'overview.firstReading'
    : readingCount === 1 ? 'overview.secondReading' : 'overview.noCompleteInterval';

  return (
    <>
      <header className="dashboard-page-header">
        <p className="dashboard-context">{objectName} <span aria-hidden="true">/</span> {t(`kind.${meterKind}`)}</p>
        <h1>{meterName}</h1>
        <div className="dashboard-actions">
          {canRecord && <button type="button" className="primary" onClick={onAddReading}>
            {t(readingCount === 0 ? 'overview.addFirst' : readingCount === 1 ? 'overview.addSecond' : 'dashboard.addReading')}
          </button>}
          <div className="dashboard-filters">
            {meterSelector}
            <label className="dashboard-period">
              {t('app.period')}
              <select value={range.label} onChange={(event) => onRange(ranges.find((item) => item.label === event.target.value))}>
                {ranges.map((item) => <option key={item.label} value={item.label}>{t(item.label)}</option>)}
              </select>
            </label>
          </div>
        </div>
      </header>

      {onReviewWater && <div className="banner" role="status">
        <p>{t('water.reviewHistory')}</p>
        <button type="button" className="ghost" onClick={onReviewWater}>{t('water.reviewOpen')}</button>
      </div>}

      <dl className="dashboard-metrics">
        <div>
          <dt>{t('overview.measuredUse')}</dt>
          {latest ? (
            <>
              <dd className="dashboard-metric-value dashboard-metric-primary">{quantity(stats.liters, unit, digits)}</dd>
              <dd className="dashboard-note">{t('overview.intervalDates', {
                from: fmtDateTime(intervals[0].from, timeZone), to: fmtDateTime(latest.to, timeZone),
              })}</dd>
              <dd className="dashboard-coverage">
                {coverage ?? t('overview.measuredDuration', { measured: measuredDays })}
              </dd>
            </>
          ) : (
            <dd className="dashboard-note">{t(emptyMessage)}</dd>
          )}
        </div>
        {hasInterval && <div>
          <dt>{t('overview.dailyAverage')}</dt>
          <dd className="dashboard-metric-value">
            {shortWindow ? t('water.noDailyRate') : quantity(stats.perDay, dayUnit, digits)}
          </dd>
        </div>}
        {lastReading && <div>
          <dt>{t('overview.lastReading')}</dt>
          <dd className="dashboard-metric-value">
            {quantity(lastReading.meter, unit, digits)}
          </dd>
          <dd className="dashboard-note"><time dateTime={lastReading.read_at}>{fmtDateTime(lastReading.read_at, timeZone)}</time></dd>
        </div>}
      </dl>

      {(tankStatus || energyCosts) && <div className="dashboard-planning">
        {tankStatus}
        {energyCosts}
      </div>}

      <div className="dashboard-analysis">
        {children}
        {showDetails && (
          <aside className="dashboard-details" aria-label={t('dashboard.details')}>
            {latest && (
              <section>
                <h2>{t('overview.latestInterval')}</h2>
                <p className="dashboard-detail-value">{latest.rateSuppressed
                  ? quantity(latest.liters, unit, digits)
                  : quantity(latest.perDay, dayUnit, digits)}</p>
                <p className="dashboard-note">{t('overview.intervalDates', {
                  from: fmtDateTime(latest.from, timeZone), to: fmtDateTime(latest.to, timeZone),
                })}</p>
                <p className="dashboard-note">{latest.rateSuppressed
                  ? t('water.shortInterval', { n: fmt(latest.days * 24 * 60, 0) })
                  : comparison ?? t('overview.noComparison')}</p>
              </section>
            )}

            {hasGarden && latest && (
              <section>
                <h2>{t('overview.waterSplit')}</h2>
                {split.count > 0 && (
                  <dl className="dashboard-water-values">
                    <div><dt>{t('stat.house')}</dt><dd>{quantity(split.house, unit, digits)}</dd></div>
                    <div><dt>{t('stat.garden')}</dt><dd>{quantity(split.garden, unit, digits)}</dd></div>
                  </dl>
                )}
                <p className="dashboard-note">{split.count
                  ? t('overview.splitCoverage', { count: fmt(split.count, 0), total: fmt(intervals.length, 0) })
                  : t('overview.noSplit')}</p>
              </section>
            )}
          </aside>
        )}
      </div>
    </>
  );
}
