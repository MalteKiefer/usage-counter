import { useState } from 'react';
import { fmtMoney, formatDecimalInput, parseQuantity } from '../lib/format.js';
import { refillOperation } from '../lib/queue.js';
import QuantityField from './QuantityField.jsx';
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
  const [saveRefill] = useState(refillOperation);
  const { error, saving, saved, submit, fail } = useSubmit((body) => saveRefill(onSave, body), reset);

  const litersNum = parseQuantity(liters);
  const totalNum = parseQuantity(total);
  const pricePerLiter = litersNum > 0 && total !== '' && !Number.isNaN(totalNum) ? totalNum / litersNum : null;

  function handleSubmit(e) {
    e.preventDefault();
    if (!observation.value) {
      fail(t(observation.gap ? 'form.gapTime' : 'form.chooseTime'));
      return;
    }
    const meterNum = meter === '' ? null : parseQuantity(meter);
    const totalValue = total === '' ? null : totalNum;
    const levelNum = levelAfter === '' ? null : parseQuantity(levelAfter);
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
        <QuantityField label={t('form.refillMeter', { unit: meterUnit })} unit={meterUnit}
          placeholder={t('form.example', { v: formatDecimalInput(2119.3) })} value={meter} onChange={setMeter} />
        <QuantityField label={`${t('form.liters')} (${unit})`} unit={unit} required
          placeholder={t('form.example', { v: formatDecimalInput(2500) })} value={liters} onChange={setLiters} />
        <QuantityField label={t('form.total')} unit={currency}
          placeholder={t('form.example', { v: formatDecimalInput(2100.5) })} value={total} onChange={setTotal} />
        <label>
          {t('form.refillCurrency')}
          <select value={currency} onChange={(e) => setCurrency(e.target.value)}>
            {CURRENCIES.map((code) => <option key={code} value={code}>{code}</option>)}
          </select>
        </label>
        <QuantityField label={t('form.levelAfter', { unit })} unit={unit}
          placeholder={t('form.emptyFull')} value={levelAfter} onChange={setLevelAfter} />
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
