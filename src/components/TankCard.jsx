import { useId, useState } from 'react';
import { fmt, fmtDateTime, fmtMoney, fmtWallDate, parseNumber } from '../lib/format.js';
import { useT } from '../i18n.js';
import { useSubmit } from '../lib/useSubmit.js';

export default function TankCard({ tankSize, unit, equivalent, state, reach, rate, meterUnit, unitDay, lastRefill, sinceRefill, onSaveTank }) {
  const t = useT();
  const capacityId = useId();
  const [size, setSize] = useState(tankSize ?? '');
  const { error, saving, saved, submit, fail } = useSubmit(onSaveTank);

  function saveCapacity(e) {
    e.preventDefault();
    const value = parseNumber(size);
    if (!Number.isFinite(value)) {
      fail(t('form.invalidNumber'));
      return;
    }
    submit(value);
  }

  const pct = state && tankSize ? Math.min(100, Math.max(0, (state.level / tankSize) * 100)) : null;

  return (
    <section className="card tank">
      <h2>{t('tank.title')}</h2>

      {state ? (
        <div className="tank-level">
          <div className="gauge-head">
            <span className="stat-value">{fmt(state.level)} {unit}</span>
            {tankSize && (
              <span className="muted">{t('tank.of', { size: fmt(tankSize), unit, pct: fmt(pct) })}</span>
            )}
          </div>
          <p className="muted small">{t('tank.approx', { date: fmtDateTime(state.asOf) })}</p>
        </div>
      ) : (
        <p className="muted small">{t('tank.needs')}</p>
      )}

      {reach && (
        <div className="reach">
          {t('tank.reach', {
            date: fmtWallDate(reach.runsOut),
            days: fmt(Math.round(reach.daysLeft)),
            rate: `${fmt(rate)} ${unitDay}`,
          })}
        </div>
      )}

      {sinceRefill && sinceRefill.days > 0 && (
        <div className="last-refill">
          <span className="muted small">{t('tank.since')}</span>
          <span>
            <strong>{fmt(sinceRefill.liters, 3)} {meterUnit}</strong> · {fmt(sinceRefill.days)} {t('unit.day')} · {fmt(sinceRefill.perDay)} {unitDay}
          </span>
        </div>
      )}

      {lastRefill && (
        <div className="last-refill">
          <span className="muted small">{t('tank.last')}</span>
          <span>
            {fmtDateTime(lastRefill.filled_at)} · {fmt(lastRefill.liters)} {unit}
            {lastRefill.total_eur != null && ` · ${fmtMoney(lastRefill.total_eur)}`}
          </span>
        </div>
      )}

      <details className="tank-settings">
        <summary>{t('tank.size')}</summary>
        <form className="tank-size" onSubmit={saveCapacity} aria-busy={saving}>
          <label htmlFor={capacityId}>{t('tank.size')} ({unit})</label>
          <div className="tank-capacity">
            <input
              id={capacityId}
              type="text"
              inputMode="decimal"
              placeholder={t('form.example', { v: fmt(3000, 0) })}
              value={size}
              onChange={(e) => setSize(e.target.value)}
              disabled={saving}
              required
            />
            <button type="submit" className="ghost" disabled={saving}>
              {saving ? t('common.saving') : t('common.save')}
            </button>
          </div>
        </form>
        {equivalent && (
          <p className="muted small">
            {t('tank.equivalent', { value: fmt(equivalent.value), unit: equivalent.unit, density: fmt(equivalent.density, 2) })}
          </p>
        )}
        {error && <div className="banner error" role="alert">{error}</div>}
        {saved && <p className="record-status" role="status">{t('surface.recordSaved')}</p>}
      </details>
    </section>
  );
}
