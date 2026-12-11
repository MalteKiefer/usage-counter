import { useEffect, useId, useState } from 'react';
import { ApiError, errorText } from '../api.js';
import { elapsedDays } from '../lib/derive.js';
import { fmt, formatWaterInput, parseNumber, parseWaterReading } from '../lib/format.js';
import { isTankMeter } from '../lib/meters.js';
import { chronologyKey } from '../lib/time.js';
import { useObservation } from '../lib/useObservation.js';
import { useSubmit } from '../lib/useSubmit.js';
import { possibleWaterScale } from '../lib/water.js';
import { confirm } from './ConfirmDialog.jsx';
import { useT } from '../i18n.js';
import ObservationInput from './ObservationInput.jsx';

function readingIssue(failure, submitted, mainId, t) {
  if (!(failure instanceof ApiError)) return null;
  const cause = failure.params?.cause ?? failure;
  const { code, params } = cause;
  if (typeof code !== 'string') return null;
  let field = failure.code === 'reading.entry' ? submitted[(failure.params?.index ?? 0) - 1] : null;
  if (code.startsWith('date.') || code === 'reading.duplicate') field = 'date';
  if (code.startsWith('reading.gauge')) field = 'gauge';
  if (code.startsWith('note.')) field = 'note';
  if (code.startsWith('reading.') && !field) field = mainId;
  return field == null ? null : { field, message: errorText(new ApiError(code, params), t) };
}

// Read the main meter and any linked garden meters in one request.
export default function MeterForm({ meter, gardenMeters, readings, readingsByMeter, unit, gaugeUnit, timeZone, onSave }) {
  const t = useT();
  const id = useId();
  const [submitted, setSubmitted] = useState([]);
  const observation = useObservation(timeZone);
  const [value, setValue] = useState('');
  const [gardenValues, setGardenValues] = useState({});
  const [gauge, setGauge] = useState('');
  const [note, setNote] = useState('');
  const [localIssue, setLocalIssue] = useState(null);

  const reset = () => {
    setValue('');
    setGardenValues({});
    setGauge('');
    setNote('');
    observation.reset();
  };
  const { error, failure, saving, saved, submit, clearError } = useSubmit(onSave, reset);
  const serverIssue = readingIssue(failure, submitted, meter.id, t);
  const issue = localIssue ?? serverIssue;
  const focusField = issue ? `${id}-${issue.field}` : null;

  useEffect(() => {
    if (focusField) document.getElementById(focusField)?.focus();
  }, [focusField]);

  function clearIssue() {
    setLocalIssue(null);
    clearError();
  }

  function update(setter, next) {
    setter(next);
    clearIssue();
  }

  const hasTank = isTankMeter(meter);
  const isMainWater = meter.kind === 'water' && meter.sub_of == null;
  const last = readings.at(-1);
  const parseMeter = meter.kind === 'water' ? parseWaterReading : parseNumber;
  const valueNum = parseMeter(value);
  const preview = hasTank && value !== '' && observation.value && Number.isFinite(valueNum)
    ? buildPreview(readings, valueNum, observation.value, timeZone, t)
    : null;
  const label = isMainWater ? t('form.waterMeter', { unit }) : t('form.meterValue', { unit });

  async function handleSubmit(e) {
    e.preventDefault();
    clearIssue();
    if (!observation.value) {
      setLocalIssue({ field: 'date', message: t(observation.gap ? 'form.gapTime' : 'form.chooseTime') });
      return;
    }
    const main = valueNum;
    const level = gauge === '' ? null : parseNumber(gauge);
    if (!Number.isFinite(main) || main < 0) {
      setLocalIssue({ field: meter.id, message: t('form.invalidNumber') });
      return;
    }
    if (level !== null && (!Number.isFinite(level) || level < 0)) {
      setLocalIssue({ field: 'gauge', message: t('form.invalidNumber') });
      return;
    }
    const payloads = [{ meter_id: meter.id, read_at: observation.value, meter: main, note }];
    if (hasTank) payloads[0].tank_level = level;
    for (const gardenMeter of gardenMeters) {
      const input = gardenValues[gardenMeter.id] ?? '';
      if (input === '') continue;
      const sub = parseWaterReading(input);
      if (!Number.isFinite(sub) || sub < 0) {
        setLocalIssue({ field: gardenMeter.id, message: t('form.invalidNumber') });
        return;
      }
      payloads.push({ meter_id: gardenMeter.id, read_at: observation.value, meter: sub, note });
    }
    if (meter.kind === 'water') {
      const readingTime = chronologyKey(observation.value, timeZone);
      const questionable = payloads.flatMap((row) => {
        const previous = readingsByMeter.get(row.meter_id)?.findLast(
          (entry) => chronologyKey(entry.read_at, timeZone) < readingTime,
        );
        const candidate = possibleWaterScale(row.meter, previous?.meter);
        return candidate == null ? [] : [t('form.waterCheck', {
          entered: formatWaterInput(row.meter), alternative: formatWaterInput(candidate),
        })];
      });
      if (questionable.length && !(await confirm(questionable.join(' '), {
        title: t('form.waterConfirmTitle'),
        confirmLabel: t('form.waterConfirmKeep'),
      }))) return;
    }
    setSubmitted(payloads.map((row) => row.meter_id));
    submit(payloads);
  }

  function fieldProperties(field) {
    return {
      id: `${id}-${field}`,
      'aria-invalid': issue?.field === field || undefined,
      'aria-describedby': issue?.field === field ? `${id}-${field}-error` : undefined,
    };
  }

  function fieldFeedback(field, hint) {
    if (issue?.field === field) return (
      <small id={`${id}-${field}-error`} className="field-error" role="alert">{issue.message}</small>
    );
    return hint && <small className="muted">{hint}</small>;
  }

  return (
    <form className="form record-form" onSubmit={handleSubmit} aria-busy={saving}>
      <fieldset className="record-fields" disabled={saving}>
        <ObservationInput
          observation={observation}
          timeZone={timeZone}
          onChange={clearIssue}
          id={`${id}-date`}
          error={observation.gap ? t('form.gapTime') : issue?.field === 'date' ? issue.message : null}
        />
        <label>
          {label}
          <input
            {...fieldProperties(meter.id)}
            type="text"
            inputMode="decimal"
            value={value}
            onChange={(e) => update(setValue, e.target.value)}
            required
          />
          {fieldFeedback(meter.id, last && t('form.last', { v: `${fmt(last.meter, 3)} ${unit}` }))}
          {meter.kind === 'water' && <small className="muted">{t('form.waterDecimals')}</small>}
          {meter.kind === 'water' && Number.isFinite(valueNum) &&
            <small className="muted">{t('form.waterWillSave', { value: formatWaterInput(valueNum) })}</small>}
        </label>
        {gardenMeters.map((gardenMeter) => {
          const previous = readingsByMeter.get(gardenMeter.id)?.at(-1);
          return (
            <label key={gardenMeter.id}>
              {gardenMeters.length === 1
                ? t('form.gardenMeter', { unit })
                : t('form.namedGardenMeter', { name: gardenMeter.name, unit })}
              <input
                {...fieldProperties(gardenMeter.id)}
                type="text"
                inputMode="decimal"
                value={gardenValues[gardenMeter.id] ?? ''}
                onChange={(e) => update(setGardenValues, { ...gardenValues, [gardenMeter.id]: e.target.value })}
              />
              {fieldFeedback(gardenMeter.id, previous && t('form.last', { v: `${fmt(previous.meter, 3)} ${unit}` }))}
              {Number.isFinite(parseWaterReading(gardenValues[gardenMeter.id] ?? '')) &&
                <small className="muted">{t('form.waterWillSave', { value: formatWaterInput(parseWaterReading(gardenValues[gardenMeter.id])) })}</small>}
            </label>
          );
        })}
        {hasTank && (
          <label>
            {t('form.gaugeOpt', { unit: gaugeUnit })}
            <input
              {...fieldProperties('gauge')}
              type="text"
              inputMode="decimal"
              placeholder={t('form.example', { v: fmt(420, 0) })}
              value={gauge}
              onChange={(e) => update(setGauge, e.target.value)}
            />
            {fieldFeedback('gauge')}
          </label>
        )}
        <label>
          {t('form.note')}
          <input {...fieldProperties('note')} type="text" maxLength={200} value={note} onChange={(e) => update(setNote, e.target.value)} />
          {fieldFeedback('note')}
        </label>
      </fieldset>

      {gardenMeters.length > 0 && <p className="muted small">{t('form.gardenCoverage')}</p>}
      {preview && (
        <div className={`preview ${preview.invalid ? 'invalid' : ''}`}>
          {preview.invalid ? (
            <span>{preview.invalid}</span>
          ) : (
            <>
              <strong>+{fmt(preview.liters)} {unit}</strong>{' '}
              {t('form.inDays', { n: fmt(preview.days) })}
              <span className="muted"> · {fmt(preview.perDay)} {unit}/{t('unit.day')}</span>
            </>
          )}
        </div>
      )}
      {error && !serverIssue && <div className="banner error" role="alert">{error}</div>}

      <div className="record-actions">
        <button type="submit" className="primary" disabled={saving}>
          {saving ? t('common.saving') : t('form.saveReading')}
        </button>
        {saved && <p className="record-status" role="status">{t('surface.recordSaved')}</p>}
      </div>
    </form>
  );
}

// The value must fit between the readings around its time.
function buildPreview(readings, value, readAt, timeZone, t) {
  const time = chronologyKey(readAt, timeZone);
  const position = (r) => chronologyKey(r.read_at, timeZone);
  if (readings.some((r) => position(r) === time)) return { invalid: t('form.invalidDup') };
  const prev = readings.findLast((r) => position(r) < time);
  const next = readings.find((r) => position(r) > time);
  if (prev && value < prev.meter) return { invalid: t('form.invalidLow') };
  if (next && value > next.meter) return { invalid: t('form.invalidHigh') };
  if (!prev) return null;
  const liters = value - prev.meter;
  const days = elapsedDays(prev.read_at, readAt, timeZone);
  return { liters, days, perDay: liters / days };
}
