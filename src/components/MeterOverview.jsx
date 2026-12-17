import { MIN_WATER_RATE_DAYS } from '../lib/water.js';
import { fmt, fmtDateTime } from '../lib/format.js';
import { useT } from '../i18n.js';

const quantity = (value, unit, digits) => `${fmt(value, digits)}\u00a0${unit}`;

export default function MeterOverview({
  meterName, meterKind, objectName, intervals, stats, readingCount, lastReading, units, hasGarden, range, ranges, onRange, onAddReading,
  meterSelector, tankStatus, energyCosts, timeZone, canRecord, onReviewWater, onHistory, children,
}) {
  const t = useT();
  const { unit, dayUnit, digits } = units;
  const latest = intervals.at(-1);
  const previous = intervals.at(-2);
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
  const showingWindow = range.days !== null;
  const measuredDays = fmt(stats.spanDays, stats.spanDays < 1 ? 3 : 1);
  const timestamp = (value) => fmtDateTime(value, timeZone).replace(' ', '\u00a0');
  const coverage = latest && showingWindow
    ? t('overview.windowCoverage', { measured: measuredDays, days: fmt(range.days, 0) })
    : null;
  const emptyMessage = !canRecord ? 'overview.noMeasurements' : readingCount === 0 ? 'overview.firstReading'
    : readingCount === 1 ? 'overview.secondReading' : 'overview.noCompleteInterval';

  return (
    <>
      <header className="dashboard-page-header overview-heading">
        <p className="dashboard-context">{objectName}
          {meterName !== t(`kind.${meterKind}`) && <> <span aria-hidden="true">/</span> {t(`kind.${meterKind}`)}</>}
        </p>
        <div className="dashboard-page-title">
          <h1>{meterSelector ? t('nav.overview') : meterName}</h1>
          {canRecord && <button type="button" className="primary" onClick={onAddReading}>
            <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
              <path d="M9 3v12M3 9h12" />
            </svg>
            {t(readingCount === 0 ? 'overview.addFirst' : readingCount === 1 ? 'overview.addSecond' : 'dashboard.addReading')}
          </button>}
        </div>
        <div className="dashboard-filters">
          {meterSelector}
          <label className="dashboard-period">
            <span className={meterSelector ? 'visually-hidden' : undefined}>{t('app.period')}</span>
            <select value={range.label} onChange={(event) => onRange(ranges.find((item) => item.label === event.target.value))}>
              {ranges.map((item) => <option key={item.label} value={item.label}>{t(item.label)}</option>)}
            </select>
          </label>
        </div>
      </header>

      {onReviewWater && <div className="banner" role="status">
        <p>{t('water.reviewHistory')}</p>
        <button type="button" className="ghost" onClick={onReviewWater}>{t('water.reviewOpen')}</button>
      </div>}

      <dl className={`dashboard-metrics${latest ? '' : ' dashboard-metrics-empty'}`}>
        <div>
          <dt>{t('overview.measuredUse')}</dt>
          {latest ? (
            <>
              <dd className="dashboard-metric-value dashboard-metric-primary">{fmt(stats.liters, digits)}&nbsp;<span>{unit}</span></dd>
              <dd className="dashboard-note">{t('overview.intervalDates', {
                from: timestamp(intervals[0].from), to: timestamp(latest.to),
              })}</dd>
            </>
          ) : (
            <dd className="dashboard-note">{t(emptyMessage)}
              {showingWindow && readingCount >= 2 && <button className="metric-action" type="button"
                onClick={() => onRange(ranges.find((item) => item.days === null))}>{t('overview.showAll')}</button>}
            </dd>
          )}
        </div>
        {latest && <div>
          <dt>{t('overview.dailyAverage')}</dt>
          <dd className="dashboard-metric-value">
            {shortWindow ? t('water.noDailyRate') : <>{fmt(stats.perDay, digits)}&nbsp;<span>{dayUnit}</span></>}
          </dd>
          <dd className="dashboard-note">{coverage ?? t(measuredDays === '1' ? 'overview.measuredDay' : 'overview.measuredDuration', { measured: measuredDays })}</dd>
        </div>}
        {lastReading && <div>
          <dt><button type="button" className="metric-action" onClick={onHistory}>
            {t('overview.lastReading')}<span aria-hidden="true">&nbsp;↗</span>
            <span className="visually-hidden">{t('nav.history')}</span>
          </button></dt>
          <dd className="dashboard-metric-value">
            {fmt(lastReading.meter, 3)}&nbsp;<span>{unit}</span>
          </dd>
          <dd className="dashboard-note"><time dateTime={lastReading.read_at}>{fmtDateTime(lastReading.read_at, timeZone)}</time></dd>
        </div>}
      </dl>

      {(tankStatus || energyCosts || children) && <div className="dashboard-grid">
        {(tankStatus || energyCosts) && <div className="dashboard-planning">
          {tankStatus}
          {energyCosts}
        </div>}
        {children && <div className="dashboard-analysis">
          {children}
          {latest && (
            <aside className="dashboard-details" aria-label={t('dashboard.details')}>
              <section>
                <h2>{t('overview.latestInterval')}</h2>
                <p className="dashboard-detail-value">{latest.rateSuppressed
                  ? quantity(latest.liters, unit, digits)
                  : quantity(latest.perDay, dayUnit, digits)}</p>
                <p className="dashboard-note">{t('overview.intervalDates', {
                  from: timestamp(latest.from), to: timestamp(latest.to),
                })}</p>
                <p className="dashboard-note">{latest.rateSuppressed
                  ? t('water.shortInterval', { n: fmt(latest.days * 24 * 60, 0) })
                  : comparison ?? t('overview.noComparison')}</p>
              </section>
              {hasGarden && (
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
        </div>}
      </div>}
    </>
  );
}
