import { useId, useState } from 'react';
import { errorText } from '../api.js';
import { useT } from '../i18n.js';
import { formatDecimalInput, parseDecimalInput } from '../lib/format.js';
import { isTankMeter, supportsUtilityTariff } from '../lib/meters.js';
import { unitsFor } from '../lib/units.js';
import ContractDocument from './ContractDocument.jsx';
import { confirm } from './ConfirmDialog.jsx';

const GAS_AMOUNTS = ['pricePerKwh', 'annualBasePrice', 'calorificValue', 'conditionNumber'];
const UTILITY_AMOUNTS = ['pricePerUnit', 'annualBasePrice'];
const WASTEWATER_AMOUNTS = ['wastewaterPricePerM3', 'wastewaterAnnualBasePrice'];

function draftValues(tariff, fields) {
  return {
    ...Object.fromEntries(fields.map((field) => [field, tariff?.[field] != null ? formatDecimalInput(tariff[field]) : ''])),
    validFrom: tariff?.validFrom ?? '',
  };
}

function TariffForm({ meter, field, onSave, stale }) {
  const t = useT();
  const helpId = useId();
  const gas = field === 'gasTariff';
  const unit = unitsFor(meter.kind, t).unit;
  const fields = gas ? GAS_AMOUNTS : meter.kind === 'water'
    ? [...UTILITY_AMOUNTS, ...WASTEWATER_AMOUNTS] : UTILITY_AMOUNTS;
  const existing = meter[field];
  const [manualDraft, setManualDraft] = useState(() => draftValues(existing, fields));
  const [imported, setImported] = useState(null);
  const [documentKey, setDocumentKey] = useState(0);
  const [result, setResult] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const draft = { ...manualDraft, ...imported?.values };
  const values = fields.map((name) => draft[name] === '' && WASTEWATER_AMOUNTS.includes(name) ? 0 : parseDecimalInput(draft[name]));
  const valid = values.every(Number.isFinite) && (!gas || (values[2] > 0 && values[3] > 0)) && Boolean(draft.validFrom);
  const changed = fields.some((name, index) => existing?.[name] !== values[index]) ||
    existing?.validFrom !== draft.validFrom;
  const ocrFields = [...fields, 'validFrom'].map((name) => ({ name, label: t(`energy.${name}`, { unit }) }));

  function clearSuggestions() {
    setImported(null);
    setResult(null);
  }

  function importSuggestions(suggestions, revision) {
    const next = Object.fromEntries(Object.entries(suggestions).map(([name, value]) => [
      name, name === 'validFrom' ? value : formatDecimalInput(value),
    ]));
    setImported((previous) => ({
      revision,
      values: previous?.revision === revision ? { ...previous.values, ...next } : next,
    }));
    setError(null);
    setResult('ocr.imported');
  }

  function change(name, value) {
    setManualDraft((previous) => ({ ...previous, [name]: value }));
    setImported((previous) => {
      if (!previous || !Object.hasOwn(previous.values, name)) return previous;
      const values = { ...previous.values };
      delete values[name];
      return Object.keys(values).length ? { ...previous, values } : null;
    });
    setError(null);
    setResult(null);
  }

  async function save(tariff) {
    setSaving(true);
    setResult(null);
    setError(null);
    try {
      const updated = await onSave(meter.id, field, tariff, tariff === null ? undefined : imported?.revision);
      setManualDraft(draftValues(updated[field], fields));
      setImported(null);
      setResult(tariff === null ? 'energy.tariffRemoved' : 'energy.tariffSaved');
    } catch (failure) {
      if (failure.code === 'ocr.stale') {
        clearSuggestions();
        setDocumentKey((previous) => previous + 1);
      }
      setError(failure);
    } finally {
      setSaving(false);
    }
  }

  function submit(event) {
    event.preventDefault();
    if (!valid || !changed || saving || stale) return;
    save({ ...Object.fromEntries(fields.map((name, index) => [name, values[index]])), validFrom: draft.validFrom });
  }

  async function remove() {
    if (stale || saving) return;
    const accepted = await confirm(t('energy.removeQuestion'), {
      title: t('energy.removeTariff'), confirmLabel: t('energy.removeTariff'), destructive: true,
    });
    if (accepted) await save(null);
  }

  return (
    <>
      <ContractDocument key={documentKey} meterId={meter.id} stale={stale} disabled={saving}
        ocrFields={ocrFields} onUseOcr={importSuggestions} onDocumentChanged={clearSuggestions} />
      <form className="energy-tariff-form" onSubmit={submit} aria-busy={saving} aria-describedby={helpId}>
        <fieldset disabled={saving || stale}>
          <legend className="visually-hidden">{t('energy.tariffTitle')}</legend>
          {fields.map((name) => (
            <label key={name} className="settings-field">
              <span>{t(`energy.${name}`, { unit })}</span>
              <input inputMode="decimal" required={!WASTEWATER_AMOUNTS.includes(name)} value={draft[name]} onChange={(event) => change(name, event.target.value)} />
            </label>
          ))}
          <label className="settings-field">
            <span>{t('energy.validFrom')}</span>
            <input type="date" required value={draft.validFrom} onChange={(event) => change('validFrom', event.target.value)} />
          </label>
        </fieldset>
        <p id={helpId} className="muted">{t(gas ? 'energy.tariffHint' : meter.kind === 'water' ? 'energy.waterHint' : 'energy.utilityHint')}</p>
        <p className="muted">{t('energy.historyHint')}</p>
        <div className="settings-actions">
          <button type="submit" className="primary" disabled={!valid || !changed || saving || stale}>{t('settingsPage.save')}</button>
          {existing && <button type="button" className="ghost" onClick={remove} disabled={saving || stale}>{t('energy.removeTariff')}</button>}
          {imported && <button type="button" className="ghost" onClick={clearSuggestions} disabled={saving || stale}>{t('ocr.undo')}</button>}
          {result && <span className="settings-success" role="status">{t(result)}</span>}
        </div>
        {error && <p className="banner error" role="alert">{errorText(error, t)}</p>}
      </form>
    </>
  );
}

export default function EnergySettings({ object, meters, preferredMeterId, onSave, stale }) {
  const t = useT();
  const headingId = useId();
  const [meterId, setMeterId] = useState(preferredMeterId);
  const contractMeters = meters?.filter((item) => item.sub_of == null);
  const meter = contractMeters?.find(({ id }) => id === meterId) ?? contractMeters?.[0];
  const tariffField = meter && (meter.kind === 'gas' && !isTankMeter(meter) ? 'gasTariff'
    : supportsUtilityTariff(meter) ? 'utilityTariff' : null);
  return (
    <section className="settings-energy" aria-labelledby={headingId}>
      <h2 id={headingId}>{t('energy.settingsTitle')}</h2>
      {object && !meters ? <p className="muted" role="status">{t('app.loading')}</p> : meter ? (
        <>
          <label className="settings-field">
            <span>{t('nav.meter')}</span>
            <select value={meter.id} onChange={(event) => setMeterId(Number(event.target.value))}>
              {contractMeters.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </label>
          {tariffField
            ? <TariffForm key={meter.id + '-tariff'} meter={meter} field={tariffField} stale={stale} onSave={onSave} />
            : <ContractDocument key={meter.id + '-document'} meterId={meter.id} stale={stale} />}
        </>
      ) : <p className="muted">{t('energy.noPrimaryMeter')}</p>}
    </section>
  );
}
