import { useEffect, useId, useState } from 'react';
import { ApiError, errorText } from '../api.js';
import { readingPreview } from '../lib/readingPreview.js';
import { fmt, fmtDateTime, formatDecimalInput, formatWaterInput, parseQuantity, parseWaterReading } from '../lib/format.js';
import QuantityField from './QuantityField.jsx';
import { companionRegisters, isTankMeter, isWoodFuel, KWH_KINDS } from '../lib/meters.js';
import { chronologyKey } from '../lib/time.js';
import { useObservation } from '../lib/useObservation.js';
import { useSubmit } from '../lib/useSubmit.js';
import { possibleWaterScale } from '../lib/water.js';
import { confirm } from './ConfirmDialog.jsx';
import { useT } from '../i18n.js';
import ObservationInput from './ObservationInput.jsx';

function ReadingPreview({ preview, timeZone, t, unit, water }) {
  if (preview.invalid) return <small className="field-error" role="status">{t(preview.invalid)}</small>;
  if (preview.amount == null) return null;
  const amount = fmt(preview.amount, 3);
  return (
    <small role="status">
      <strong>{water ? t('form.waterDifference', {
        volume: amount, litres: fmt(preview.amount * 1000, 3),
      }) : `+${amount} ${unit}`}</strong>{' '}
      {t('form.since', { date: fmtDateTime(preview.previous.read_at, timeZone) })}
    </small>
  );
}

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

// Submit one observation time for the main meter and any additional registers read with it.
export default function MeterForm({ meter, meters = [], gardenMeters, readings, readingsByMeter, unit, gaugeUnit, timeZone, onSave }) {
  const t = useT();
  const id = useId();
  const [submitted, setSubmitted] = useState([]);
  const observation = useObservation(timeZone);
  const [value, setValue] = useState('');
  const [otherValues, setOtherValues] = useState({});
  const [gauge, setGauge] = useState('');
  const [note, setNote] = useState('');
  const [localIssue, setLocalIssue] = useState(null);

  const reset = () => {
    setValue('');
    setOtherValues({});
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
  const wood = isWoodFuel(meter.kind);
  const energy = KWH_KINDS.includes(meter.kind);
  const additional = energy ? companionRegisters(meter, meters) : gardenMeters;
  const parseMeter = meter.kind === 'water' ? parseWaterReading : parseQuantity;
  const valueNum = parseMeter(value);
  const preview = readingPreview(readings, valueNum, observation.value, timeZone);
  const last = preview.previous;
  const label = energy ? t('form.register', { kind: t(`kind.${meter.kind}`), unit })
    : t(isMainWater ? 'form.waterMeter' : wood ? 'stock.counter' : 'form.meterValue', { unit });

  async function handleSubmit(e) {
    e.preventDefault();
    clearIssue();
    if (!observation.value) {
      setLocalIssue({ field: 'date', message: t(observation.gap ? 'form.gapTime' : 'form.chooseTime') });
      return;
    }
    const main = valueNum;
    const level = gauge === '' ? null : parseQuantity(gauge);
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
    for (const other of additional) {
      const input = otherValues[other.id] ?? '';
      if (input === '') continue;
      const amount = parseMeter(input);
      if (!Number.isFinite(amount) || amount < 0) {
        setLocalIssue({ field: other.id, message: t('form.invalidNumber') });
        return;
      }
      payloads.push({ meter_id: other.id, read_at: observation.value, meter: amount, note });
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
      {energy && additional.length > 0 && <p className="muted small">{t('form.energyCoverage')}</p>}
      <fieldset className="record-fields" disabled={saving}>
        <ObservationInput
          observation={observation}
          timeZone={timeZone}
          onChange={clearIssue}
          id={`${id}-date`}
          error={observation.gap ? t('form.gapTime') : issue?.field === 'date' ? issue.message : null}
        />
        <QuantityField {...fieldProperties(meter.id)} label={label} unit={unit} water={meter.kind === 'water'}
          value={value} onChange={(next) => update(setValue, next)} required>
          {fieldFeedback(meter.id, last && t('form.last', { v: `${fmt(last.meter, 3)} ${unit}` }))}
          {wood && <small className="muted">{t('stock.counterHint')}</small>}
          {meter.kind === 'water' && <small className="muted">{t('form.waterDecimals')}</small>}
          {meter.kind === 'water' && Number.isFinite(valueNum) &&
            <small className="muted">{t('form.waterWillSave', { value: formatWaterInput(valueNum) })}</small>}
          {(meter.kind === 'water' || energy) &&
            <ReadingPreview preview={preview} timeZone={timeZone} t={t} unit={unit} water={!energy} />}
        </QuantityField>
        {additional.map((other) => {
          const text = otherValues[other.id] ?? '';
          const amount = parseMeter(text);
          const info = readingPreview(readingsByMeter.get(other.id) ?? [], amount, observation.value, timeZone);
          const otherLabel = energy ? t('form.otherRegister', { name: other.name, unit })
            : t(gardenMeters.length === 1 ? 'form.gardenMeter' : 'form.namedGardenMeter', { name: other.name, unit });
          return (
            <QuantityField key={other.id} {...fieldProperties(other.id)} label={otherLabel} unit={unit} water={!energy}
              value={text} onChange={(next) => update(setOtherValues, { ...otherValues, [other.id]: next })}>
              {fieldFeedback(other.id, info.previous && t('form.last', { v: `${fmt(info.previous.meter, 3)} ${unit}` }))}
              {energy && <small className="muted">{t(`kind.${other.kind}`)}</small>}
              {!energy && Number.isFinite(amount) &&
                <small className="muted">{t('form.waterWillSave', { value: formatWaterInput(amount) })}</small>}
              <ReadingPreview preview={info} timeZone={timeZone} t={t} unit={unit} water={!energy} />
            </QuantityField>
          );
        })}
        {hasTank && (
          <QuantityField {...fieldProperties('gauge')} label={t(wood ? 'stock.levelOpt' : 'form.gaugeOpt', { unit: gaugeUnit })} unit={gaugeUnit}
            placeholder={t('form.example', { v: formatDecimalInput(gaugeUnit === 'rm' ? 3.5 : 420) })}
            value={gauge} onChange={(next) => update(setGauge, next)}>
            {fieldFeedback('gauge')}
          </QuantityField>
        )}
        <label>
          {t('form.note')}
          <input {...fieldProperties('note')} type="text" maxLength={200} value={note} onChange={(e) => update(setNote, e.target.value)} />
          {fieldFeedback('note')}
        </label>
      </fieldset>

      {gardenMeters.length > 0 && <p className="muted small">{t('form.gardenCoverage')}</p>}
      {hasTank && (preview.invalid || preview.amount != null) && (
        <div className={`preview ${preview.invalid ? 'invalid' : ''}`}>
          {preview.invalid ? (
            <span>{t(preview.invalid)}</span>
          ) : (
            <>
              <strong>+{fmt(preview.amount, 3)} {unit}</strong>{' '}
              {t('form.inDays', { n: fmt(preview.days) })}
              <span className="muted"> · {fmt(preview.perDay, 3)} {unit}/{t('unit.day')}</span>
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
