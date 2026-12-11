import { isTankMeter } from '../lib/meters.js';
import { useState } from 'react';
import { elapsedDays } from '../lib/derive.js';
import { fmt, nowLocalInput, parseNumber } from '../lib/format.js';
import { useSubmit } from '../lib/useSubmit.js';
import { useT } from '../i18n.js';

// Read the main meter and any linked garden meters in one request.
export default function MeterForm({ meter, gardenMeters, readings, unit, gaugeUnit, onSave }) {
  const t = useT();
  const [readAt, setReadAt] = useState(nowLocalInput);
  const [value, setValue] = useState('');
  const [gardenValues, setGardenValues] = useState({});
  const [gauge, setGauge] = useState('');
  const [note, setNote] = useState('');

  const reset = () => {
    setValue('');
    setGardenValues({});
    setGauge('');
    setNote('');
    setReadAt(nowLocalInput());
  };
  const { error, saving, saved, submit, fail } = useSubmit(onSave, reset);

  const hasTank = isTankMeter(meter);
  const isMainWater = meter.kind === 'water' && meter.sub_of == null;
  const last = readings.at(-1);
  const valueNum = parseNumber(value);
  const preview = hasTank && value !== '' && readAt && !Number.isNaN(valueNum) ? buildPreview(readings, valueNum, readAt, t) : null;
  const label = isMainWater ? t('form.waterMeter', { unit }) : t('form.meterValue', { unit });

  function handleSubmit(e) {
    e.preventDefault();
    const main = parseNumber(value);
    const level = gauge === '' ? null : parseNumber(gauge);
    if (!Number.isFinite(main) || (level !== null && !Number.isFinite(level))) {
      fail(t('form.invalidNumber'));
      return;
    }
    const payloads = [{ meter_id: meter.id, read_at: readAt, meter: main, note }];
    if (hasTank) payloads[0].tank_level = level;
    for (const gardenMeter of gardenMeters) {
      const input = gardenValues[gardenMeter.id] ?? '';
      if (input === '') continue;
      const sub = parseNumber(input);
      if (!Number.isFinite(sub)) {
        fail(t('form.invalidNumber'));
        return;
      }
      payloads.push({ meter_id: gardenMeter.id, read_at: readAt, meter: sub, note });
    }
    submit(payloads);
  }

  return (
    <form className="form record-form" onSubmit={handleSubmit} aria-busy={saving}>
      <fieldset className="record-fields" disabled={saving}>
        <label>
          {t('form.dateTime')}
          <input type="datetime-local" value={readAt} onChange={(e) => setReadAt(e.target.value)} required />
        </label>
        <label>
          {label}
          <input
            type="text"
            inputMode="decimal"
            placeholder={last ? t('form.last', { v: fmt(last.meter, 3) }) : label}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            required
          />
        </label>
        {gardenMeters.map((gardenMeter) => (
          <label key={gardenMeter.id}>
            {gardenMeters.length === 1
              ? t('form.gardenMeter', { unit })
              : t('form.namedGardenMeter', { name: gardenMeter.name, unit })}
            <input
              type="text"
              inputMode="decimal"
              value={gardenValues[gardenMeter.id] ?? ''}
              onChange={(e) => setGardenValues({ ...gardenValues, [gardenMeter.id]: e.target.value })}
            />
          </label>
        ))}
        {hasTank && (
          <label>
            {t('form.gaugeOpt', { unit: gaugeUnit })}
            <input
              type="text"
              inputMode="decimal"
              placeholder={t('form.example', { v: fmt(420, 0) })}
              value={gauge}
              onChange={(e) => setGauge(e.target.value)}
            />
          </label>
        )}
        <label>
          {t('form.note')}
          <input type="text" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} />
        </label>
      </fieldset>

      {preview && (
        <div className={`preview ${preview.invalid ? 'invalid' : ''}`}>
          {preview.invalid ? (
            <span>{preview.invalid}</span>
          ) : (
            <>
              <strong>
                +{fmt(preview.liters)} {unit}
              </strong>{' '}
              {t('form.inDays', { n: fmt(preview.days) })}
              <span className="muted"> · {fmt(preview.perDay)} {unit}/{t('unit.day')}</span>
            </>
          )}
        </div>
      )}
      {error && <div className="banner error" role="alert">{error}</div>}

      <div className="record-actions">
        <button type="submit" className="primary" disabled={saving}>
          {saving ? t('common.saving') : t('form.saveReading')}
        </button>
        {saved && <p className="record-status" role="status">{t('surface.recordSaved')}</p>}
      </div>
    </form>
  );
}

// Same neighbour rule as the server: the value must fit between the readings around its time.
function buildPreview(readings, value, readAt, t) {
  if (readings.some((r) => r.read_at === readAt)) return { invalid: t('form.invalidDup') };
  const prev = readings.findLast((r) => r.read_at < readAt);
  const next = readings.find((r) => r.read_at > readAt);
  if (prev && value < prev.meter) return { invalid: t('form.invalidLow') };
  if (next && value > next.meter) return { invalid: t('form.invalidHigh') };
  if (!prev) return null;
  const liters = value - prev.meter;
  const days = elapsedDays(prev.read_at, readAt);
  return { liters, days, perDay: liters / days };
}
