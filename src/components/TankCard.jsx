import { useId, useState } from 'react';
import { fmt, fmtDateTime, fmtMoney, formatDecimalInput, parseQuantity } from '../lib/format.js';
import { QuantityHint } from './QuantityField.jsx';
import { useT } from '../i18n.js';
import { useSubmit } from '../lib/useSubmit.js';
import TankLevelSummary from './TankLevelSummary.jsx';

export default function TankCard({ wood, digits = 1, tankSize, unit, equivalent, state, projection, measured, reach, rate, meterUnit, unitDay, lastRefill, sinceRefill, onSaveTank, timeZone, reachDate }) {
  const t = useT();
  const capacityId = useId();
  const [size, setSize] = useState(() => tankSize == null ? '' : formatDecimalInput(tankSize));
  const { error, saving, saved, submit, fail } = useSubmit(onSaveTank);

  function saveCapacity(e) {
    e.preventDefault();
    const value = wood && size === '' ? null : parseQuantity(size);
    if (value !== null && (!Number.isFinite(value) || value <= 0)) {
      fail(t('form.invalidNumber'));
      return;
    }
    submit(value);
  }

  return (
    <section className="card tank">
      <h2>{t(wood ? 'stock.title' : 'tank.title')}</h2>
      <TankLevelSummary
        wood={wood}
        digits={digits}
        state={state}
        projection={projection}
        measured={measured}
        rate={`${fmt(rate, digits)} ${unitDay}`}
        tankSize={tankSize}
        unit={unit}
        timeZone={timeZone}
        reach={reach}
        reachDate={reachDate}
      />

      {sinceRefill && sinceRefill.days > 0 && (
        <div className="last-refill">
          <span className="muted small">{t(wood ? 'stock.since' : 'tank.since')}</span>
          <span>
            <strong>{fmt(sinceRefill.liters, 3)} {meterUnit}</strong> · {fmt(sinceRefill.days)} {t('unit.day')} · {fmt(sinceRefill.perDay, digits)} {unitDay}
          </span>
        </div>
      )}

      {lastRefill && (
        <div className="last-refill">
          <span className="muted small">{t(wood ? 'stock.last' : 'tank.last')}</span>
          <span>
            {fmtDateTime(lastRefill.filled_at, timeZone)} · {fmt(lastRefill.liters, 3)} {unit}
            {lastRefill.total_eur != null && ` · ${fmtMoney(lastRefill.total_eur, lastRefill.currency ?? 'EUR')}`}
          </span>
        </div>
      )}

      {onSaveTank && <details className="tank-settings">
        <summary>{t(wood ? 'stock.size' : 'tank.size')}</summary>
        <form className="tank-size" onSubmit={saveCapacity} aria-busy={saving}>
          <label htmlFor={capacityId}>{t(wood ? 'stock.optionalSize' : 'tank.size')} ({unit})</label>
          <div className="tank-capacity">
            <input
              id={capacityId}
              type="text"
              inputMode="decimal"
              placeholder={t('form.example', { v: formatDecimalInput(unit === 'rm' ? 10 : 3000) })}
              value={size}
              onChange={(e) => setSize(e.target.value)}
              disabled={saving}
              required={!wood}
            />
            <button type="submit" className="ghost" disabled={saving}>
              {saving ? t('common.saving') : t('common.save')}
            </button>
          </div>
          <QuantityHint value={size} unit={unit} onChoose={setSize} disabled={saving} />
        </form>
        {equivalent && (
          <p className="muted small">
            {t('tank.equivalent', { value: fmt(equivalent.value), unit: equivalent.unit, density: fmt(equivalent.density, 2) })}
          </p>
        )}
        {error && <div className="banner error" role="alert">{error}</div>}
        {saved && <p className="record-status" role="status">{t('surface.recordSaved')}</p>}
      </details>}
    </section>
  );
}
