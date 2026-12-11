import { fmt, fmtDateTime } from '../lib/format.js';
import { useT } from '../i18n.js';

export default function TankLevelSummary({ state, projection, measured, rate, tankSize, unit, timeZone, compact = false }) {
  const t = useT();
  const current = projection ?? state;
  const lastMeasured = measured && t('tank.lastMeasured', {
    amount: `${fmt(measured.level)} ${unit}`,
    date: fmtDateTime(measured.t, timeZone),
  });
  if (!current) return (
    <div className="tank-level">
      <p className="muted small tank-level-caption">{t('tank.needs')}</p>
      {lastMeasured && <p className="muted small tank-level-caption">{lastMeasured}</p>}
    </div>
  );
  const source = t(`tank.source.${state.source}`);
  const date = fmtDateTime(state.asOf, timeZone);
  const pct = tankSize ? Math.min(100, Math.max(0, (current.level / tankSize) * 100)) : null;
  const showMeasured = measured && (projection || state.source !== 'measured' || state.asOf !== measured.t);

  return (
    <div className="tank-level">
      <div className="gauge-head">
        <strong className="tank-level-value">{fmt(current.level)} {unit}</strong>
        {tankSize && <span className="muted small">{t('tank.of', { size: fmt(tankSize), unit, pct: fmt(pct) })}</span>}
      </div>
      <p className="muted small tank-level-caption">{projection ? t('tank.estimateNow', {
        date: fmtDateTime(projection.asOf, timeZone),
      }) : t('tank.sourceAt', { source, date })}</p>
      {projection && (compact ? (
        <details className="dashboard-disclosure">
          <summary>{t('energy.tankDetails')}</summary>
          <p className="muted small tank-level-caption">{t('tank.projectedFrom', { source, date, rate })}</p>
          {showMeasured && (state.source !== 'measured' || measured.t !== state.asOf) &&
            <p className="muted small tank-level-caption">{lastMeasured}</p>}
        </details>
      ) : <p className="muted small tank-level-caption">{t('tank.projectedFrom', { source, date, rate })}</p>)}
      {(!projection || !compact) && showMeasured && <p className="muted small tank-level-caption">{lastMeasured}</p>}
    </div>
  );
}
