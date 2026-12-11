import { useState } from 'react';
import { fmt, nowLocalInput, parseNumber } from '../lib/format.js';
import { useSubmit } from '../lib/useSubmit.js';
import { useT } from '../i18n.js';

// Gauge value on its own. It anchors the estimate only with a meter reading in the same minute.
export default function TankLevelForm({ unit, onSave }) {
  const t = useT();
  const [readAt, setReadAt] = useState(nowLocalInput);
  const [level, setLevel] = useState('');
  const [note, setNote] = useState('');

  const reset = () => {
    setLevel('');
    setNote('');
    setReadAt(nowLocalInput());
  };
  const { error, saving, saved, submit, fail } = useSubmit(onSave, reset);

  function handleSubmit(e) {
    e.preventDefault();
    const value = parseNumber(level);
    if (Number.isNaN(value)) {
      fail(t('form.invalidNumber'));
      return;
    }
    submit({ read_at: readAt, level: value, note });
  }

  return (
    <form className="form record-form" onSubmit={handleSubmit} aria-busy={saving}>
      <fieldset className="record-fields" disabled={saving}>
        <label>
          {t('form.dateTime')}
          <input type="datetime-local" value={readAt} onChange={(e) => setReadAt(e.target.value)} required />
        </label>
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
