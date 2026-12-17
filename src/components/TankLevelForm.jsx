import { useState } from 'react';
import { formatDecimalInput, parseQuantity } from '../lib/format.js';
import QuantityField from './QuantityField.jsx';
import { useObservation } from '../lib/useObservation.js';
import ObservationInput from './ObservationInput.jsx';
import { useSubmit } from '../lib/useSubmit.js';
import { useT } from '../i18n.js';

// A standalone stocktake or tank measurement.
export default function TankLevelForm({ wood, unit, timeZone, onSave }) {
  const t = useT();
  const observation = useObservation(timeZone);
  const [level, setLevel] = useState('');
  const [note, setNote] = useState('');

  const reset = () => {
    setLevel('');
    setNote('');
    observation.reset();
  };
  const { error, saving, saved, submit, fail } = useSubmit(onSave, reset);

  function handleSubmit(e) {
    e.preventDefault();
    if (!observation.value) {
      fail(t(observation.gap ? 'form.gapTime' : 'form.chooseTime'));
      return;
    }
    const value = parseQuantity(level);
    if (!Number.isFinite(value) || value < 0) {
      fail(t('form.invalidNumber'));
      return;
    }
    submit({ read_at: observation.value, level: value, note });
  }

  return (
    <form className="form record-form" onSubmit={handleSubmit} aria-busy={saving}>
      <fieldset className="record-fields" disabled={saving}>
        <ObservationInput observation={observation} timeZone={timeZone} error={observation.gap ? t('form.gapTime') : null} />
        <QuantityField label={`${t(wood ? 'stock.level' : 'form.gaugeLevel')} (${unit})`} unit={unit} required
          placeholder={t('form.example', { v: formatDecimalInput(unit === 'rm' ? 3.5 : 420) })} value={level} onChange={setLevel}>
          {wood && <small className="muted">{t('stock.levelHint')}</small>}
        </QuantityField>
        <label>
          {t('form.note')}
          <input type="text" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} />
        </label>
      </fieldset>

      {error && <div className="banner error" role="alert">{error}</div>}
      <div className="record-actions">
        <button type="submit" className="primary" disabled={saving}>
          {saving ? t('common.saving') : t(wood ? 'stock.saveLevel' : 'form.saveGauge')}
        </button>
        {saved && <p className="record-status" role="status">{t('surface.recordSaved')}</p>}
      </div>
    </form>
  );
}
