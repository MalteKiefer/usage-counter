import { useState } from 'react';
import { fmt, parseNumber } from '../lib/format.js';
import { useObservation } from '../lib/useObservation.js';
import ObservationInput from './ObservationInput.jsx';
import { useSubmit } from '../lib/useSubmit.js';
import { useT } from '../i18n.js';

// Gauge value on its own. It anchors the estimate only with a meter reading in the same minute.
export default function TankLevelForm({ unit, timeZone, onSave }) {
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
    const value = parseNumber(level);
    if (Number.isNaN(value)) {
      fail(t('form.invalidNumber'));
      return;
    }
    submit({ read_at: observation.value, level: value, note });
  }

  return (
    <form className="form record-form" onSubmit={handleSubmit} aria-busy={saving}>
      <fieldset className="record-fields" disabled={saving}>
        <ObservationInput observation={observation} timeZone={timeZone} error={observation.gap ? t('form.gapTime') : null} />
        <label>
          {t('form.gaugeLevel')} ({unit})
          <input
            type="text"
            inputMode="decimal"
            placeholder={t('form.example', { v: fmt(420, 0) })}
            value={level}
            onChange={(e) => setLevel(e.target.value)}
            required
          />
        </label>
        <label>
          {t('form.note')}
          <input type="text" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} />
        </label>
      </fieldset>

      {error && <div className="banner error" role="alert">{error}</div>}
      <div className="record-actions">
        <button type="submit" className="primary" disabled={saving}>
          {saving ? t('common.saving') : t('form.saveGauge')}
        </button>
        {saved && <p className="record-status" role="status">{t('surface.recordSaved')}</p>}
      </div>
    </form>
  );
}
