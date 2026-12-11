import { useId } from 'react';
import { useT } from '../i18n.js';

export default function ObservationInput({ observation, timeZone, error, id, onChange }) {
  const t = useT();
  const helpId = useId();
  return (
    <div className="observation-fields">
      <label htmlFor={id}>
        {t('form.dateTime')}
        <input
          id={id}
          type="datetime-local"
          value={observation.wall}
          onChange={(event) => { observation.change(event.target.value); onChange?.(); }}
          aria-invalid={Boolean(error) || undefined}
          aria-describedby={timeZone || error ? helpId : undefined}
          required
        />
      </label>
      {(timeZone || error) && (
        <div id={helpId} className="small">
          {timeZone && <div className="muted">{t('form.atPropertyZone', { zone: timeZone })}</div>}
          {error && <div className="field-error" role="alert">{error}</div>}
        </div>
      )}
      {observation.candidates.length > 1 && (
        <label>
          {t('form.repeatedTime')}
          <select value={observation.choice} onChange={(event) => { observation.setChoice(event.target.value); onChange?.(); }} required>
            <option value="">{t('form.chooseTime')}</option>
            {observation.candidates.map((candidate, index) => (
              <option key={candidate} value={candidate}>
                {t(index === 0 ? 'form.earlierTime' : 'form.laterTime', { utc: candidate.slice(11, 16) })}
              </option>
            ))}
          </select>
        </label>
      )}
    </div>
  );
}
