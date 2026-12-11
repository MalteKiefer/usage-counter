import { useState } from 'react';
import { fmt, fmtMoney, parseNumber } from '../lib/format.js';
import { CURRENCIES } from '../lib/locale.js';
import { useObservation } from '../lib/useObservation.js';
import ObservationInput from './ObservationInput.jsx';
import { useSubmit } from '../lib/useSubmit.js';
import { useT } from '../i18n.js';

export default function RefillForm({ unit, meterUnit, timeZone, defaultCurrency = 'EUR', onSave }) {
  const t = useT();
  const observation = useObservation(timeZone);
  const [currency, setCurrency] = useState(defaultCurrency);
  const [meter, setMeter] = useState('');
  const [liters, setLiters] = useState('');
  const [total, setTotal] = useState('');
  const [levelAfter, setLevelAfter] = useState('');
  const [note, setNote] = useState('');

  const reset = () => {
    setMeter('');
    setLiters('');
    setTotal('');
    setLevelAfter('');
    setNote('');
    observation.reset();
  };
  const { error, saving, saved, submit, fail } = useSubmit(onSave, reset);

  const litersNum = parseNumber(liters);
  const totalNum = parseNumber(total);
  const pricePerLiter = litersNum > 0 && total !== '' && !Number.isNaN(totalNum) ? totalNum / litersNum : null;

  function handleSubmit(e) {
    e.preventDefault();
    if (!observation.value) {
      fail(t(observation.gap ? 'form.gapTime' : 'form.chooseTime'));
      return;
    }
    const meterNum = meter === '' ? null : parseNumber(meter);
    const totalValue = total === '' ? null : totalNum;
    const levelNum = levelAfter === '' ? null : parseNumber(levelAfter);
    const values = [meterNum, litersNum, totalValue, levelNum];
    if (values.some((v) => v !== null && Number.isNaN(v))) {
      fail(t('form.invalidNumber'));
      return;
    }
    submit({
      filled_at: observation.value,
      meter: meterNum,
      liters: litersNum,
      total_eur: totalValue,
      currency,
      level_after: levelNum,
      note,
    });
  }

  return (
    <form className="form record-form" onSubmit={handleSubmit} aria-busy={saving}>
      <fieldset className="record-fields" disabled={saving}>
        <ObservationInput observation={observation} timeZone={timeZone} error={observation.gap ? t('form.gapTime') : null} />
        <label>
          {t('form.refillMeter', { unit: meterUnit })}
          <input
            type="text"
            inputMode="decimal"
            placeholder={t('form.example', { v: fmt(2119.3, 1) })}
            value={meter}
            onChange={(e) => setMeter(e.target.value)}
          />
        </label>
        <label>
          {t('form.liters')} ({unit})
          <input
            type="text"
            inputMode="decimal"
            placeholder={t('form.example', { v: fmt(2500, 0) })}
            value={liters}
            onChange={(e) => setLiters(e.target.value)}
            required
          />
        </label>
        <label>
          {t('form.total')}
          <input
            type="text"
            inputMode="decimal"
            placeholder={t('form.example', { v: fmt(2100.5, 2) })}
            value={total}
            onChange={(e) => setTotal(e.target.value)}
          />
        </label>
        <label>
          {t('form.refillCurrency')}
          <select value={currency} onChange={(e) => setCurrency(e.target.value)}>
            {CURRENCIES.map((code) => <option key={code} value={code}>{code}</option>)}
          </select>
        </label>
        <label>
          {t('form.levelAfter', { unit })}
          <input
            type="text"
            inputMode="decimal"
            placeholder={t('form.emptyFull')}
            value={levelAfter}
            onChange={(e) => setLevelAfter(e.target.value)}
          />
        </label>
        <label>
          {t('form.note')}
          <input type="text" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} />
        </label>
      </fieldset>

      {pricePerLiter !== null && Number.isFinite(pricePerLiter) && (
        <div className="preview">
          <strong>{fmtMoney(pricePerLiter, currency)}</strong>
          <span className="muted"> {t('form.perLiter', { unit })}</span>
        </div>
      )}
      {error && <div className="banner error" role="alert">{error}</div>}

      <div className="record-actions">
        <button type="submit" className="primary" disabled={saving}>
          {saving ? t('common.saving') : t('form.saveRefill')}
        </button>
        {saved && <p className="record-status" role="status">{t('surface.recordSaved')}</p>}
      </div>
    </form>
  );
}
