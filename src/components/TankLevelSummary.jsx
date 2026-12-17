import { fmt, fmtDateTime } from '../lib/format.js';
import { useT } from '../i18n.js';

export default function TankLevelSummary({ wood, digits = 1, state, projection, measured, rate, tankSize, unit, timeZone, reach, reachDate }) {
  const t = useT();
  const current = projection ?? state;
  const lastMeasured = measured && t('tank.lastMeasured', {
    amount: `${fmt(measured.level, digits)} ${unit}`,
    date: fmtDateTime(measured.t, timeZone),
  });
  if (!current) return (
    <div className="tank-level">
      <p className="muted small tank-level-caption">{t(wood ? 'stock.needs' : 'tank.needs')}</p>
      {lastMeasured && <p className="muted small tank-level-caption">{lastMeasured}</p>}
    </div>
  );
  const source = t(`${wood ? 'stock' : 'tank'}.source.${state.source}`);
  const date = fmtDateTime(state.asOf, timeZone);
  const pct = tankSize ? (current.level / tankSize) * 100 : null;
  const showMeasured = measured && (state.source !== 'measured' || state.asOf !== measured.t);
  const duration = reach && (reach.daysLeft <= 0 ? 'tank.depleted'
    : reach.daysLeft < 1 ? 'tank.lessThanDay' : reach.daysLeft < 1.5 ? 'tank.oneDay' : 'tank.remaining');

  return (
    <div className="tank-level">
      <div className="tank-reading">
        {pct != null && <span className="tank-ring">
          <svg width="72" height="72" viewBox="0 0 72 72" aria-hidden="true">
            <circle cx="36" cy="36" r="32" fill="none" stroke="var(--mint)" strokeWidth="6" />
            <circle cx="36" cy="36" r="32" fill="none" stroke="var(--accent)" strokeWidth="6"
              pathLength="100" strokeDasharray={`${Math.min(100, pct)} 100`} transform="rotate(-90 36 36)" />
          </svg>
          <span>{fmt(pct)} %</span>
        </span>}
        <div>
          <strong className="tank-level-value">{fmt(current.level, digits)}&nbsp;{unit}</strong>
          {tankSize != null && <p className="muted small">{t('tank.capacity', { size: fmt(tankSize, digits), unit })}</p>}
        </div>
      </div>
      {wood && pct > 100 && <p className="field-error" role="status">{t('stock.excess')}</p>}
      <p className="muted small tank-level-caption">{projection ? t('tank.estimateNow', {
        date: fmtDateTime(projection.asOf, timeZone).replace(' ', '\u00a0'),
      }) : t('tank.sourceAt', { source, date })}</p>
      {reach && <div className="reach">
        <strong>{t(reach.daysLeft > 0 ? 'tank.until' : wood ? 'stock.recheck' : 'tank.recheck', { date: reachDate })}</strong>
        <span>{t(duration, { days: fmt(reach.daysLeft, 0), rate })}</span>
      </div>}
      {projection ? <details className="dashboard-disclosure">
        <summary>{t(wood ? 'stock.details' : 'energy.tankDetails')}</summary>
        <p className="muted small tank-level-caption">{t('tank.projectedFrom', { source, date, rate })}</p>
        {showMeasured && <p className="muted small tank-level-caption">{lastMeasured}</p>}
      </details> : showMeasured && <p className="muted small tank-level-caption">{lastMeasured}</p>}
    </div>
  );
}
