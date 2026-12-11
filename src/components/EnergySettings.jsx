import { useId, useState } from 'react';
import { errorText } from '../api.js';
import { useT } from '../i18n.js';
import { formatDecimalInput, parseDecimalInput } from '../lib/format.js';
import { isTankMeter } from '../lib/meters.js';
import { confirm } from './ConfirmDialog.jsx';

const AMOUNTS = ['pricePerKwh', 'annualBasePrice', 'calorificValue', 'conditionNumber'];

function draftValues(tariff) {
  return {
    ...Object.fromEntries(AMOUNTS.map((field) => [field, tariff ? formatDecimalInput(tariff[field]) : ''])),
    validFrom: tariff?.validFrom ?? '',
  };
}

function TariffForm({ meter, onSave, stale }) {
  const t = useT();
  const helpId = useId();
  const [draft, setDraft] = useState(() => draftValues(meter.gasTariff));
  const [result, setResult] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const values = AMOUNTS.map((field) => parseDecimalInput(draft[field]));
  const valid = values.every(Number.isFinite) && values[2] > 0 && values[3] > 0 && Boolean(draft.validFrom);
  const changed = AMOUNTS.some((field, index) => meter.gasTariff?.[field] !== values[index]) ||
    meter.gasTariff?.validFrom !== draft.validFrom;

  function change(field, value) {
    setDraft((previous) => ({ ...previous, [field]: value }));
    setError(null);
    setResult(null);
  }

  async function save(tariff) {
    setSaving(true);
    setResult(null);
    setError(null);
    try {
      const updated = await onSave(meter.id, tariff);
      setDraft(draftValues(updated.gasTariff));
      setResult(tariff === null ? 'energy.tariffRemoved' : 'energy.tariffSaved');
    } catch (failure) {
      setError(failure);
    } finally {
      setSaving(false);
    }
  }

  function submit(event) {
    event.preventDefault();
    if (!valid || !changed || saving || stale) return;
    save({ ...Object.fromEntries(AMOUNTS.map((field, index) => [field, values[index]])), validFrom: draft.validFrom });
  }

  async function remove() {
    if (stale || saving) return;
    const accepted = await confirm(t('energy.removeQuestion'), {
      title: t('energy.removeTariff'), confirmLabel: t('energy.removeTariff'), destructive: true,
    });
    if (accepted) await save(null);
  }

  return (
    <form className="energy-tariff-form" onSubmit={submit} aria-busy={saving} aria-describedby={helpId}>
      <fieldset disabled={saving || stale}>
        <legend className="visually-hidden">{t('energy.tariffTitle')}</legend>
        {AMOUNTS.map((field) => (
          <label key={field} className="settings-field">
            <span>{t(`energy.${field}`)}</span>
            <input inputMode="decimal" required value={draft[field]} onChange={(event) => change(field, event.target.value)} />
          </label>
        ))}
        <label className="settings-field">
          <span>{t('energy.validFrom')}</span>
          <input type="date" required value={draft.validFrom} onChange={(event) => change('validFrom', event.target.value)} />
        </label>
      </fieldset>
      <p id={helpId} className="muted">{t('energy.tariffHint')}</p>
      <div className="settings-actions">
        <button type="submit" className="primary" disabled={!valid || !changed || saving || stale}>{t('settingsPage.save')}</button>
        {meter.gasTariff && <button type="button" className="ghost" onClick={remove} disabled={saving || stale}>{t('energy.removeTariff')}</button>}
        {result && <span className="settings-success" role="status">{t(result)}</span>}
      </div>
      {error && <p className="banner error" role="alert">{errorText(error, t)}</p>}
    </form>
  );
}

export default function EnergySettings({ object, meters, preferredMeterId, onSave, stale }) {
  const t = useT();
  const headingId = useId();
  const [meterId, setMeterId] = useState(preferredMeterId);
  const gasMeters = meters?.filter((meter) => meter.kind === 'gas' && !isTankMeter(meter));
  const meter = gasMeters?.find(({ id }) => id === meterId) ?? gasMeters?.[0];
  return (
    <section className="settings-energy" aria-labelledby={headingId}>
      <h2 id={headingId}>{t('energy.tariffTitle')}</h2>
      {object && !meters ? <p className="muted" role="status">{t('app.loading')}</p> : meter ? (
        <>
          <label className="settings-field">
            <span>{t('nav.meter')}</span>
            <select value={meter.id} onChange={(event) => setMeterId(Number(event.target.value))}>
              {gasMeters.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </label>
          <TariffForm key={meter.id} meter={meter} stale={stale} onSave={onSave} />
        </>
      ) : <p className="muted">{t('energy.noGasMeter')}</p>}
    </section>
  );
}
