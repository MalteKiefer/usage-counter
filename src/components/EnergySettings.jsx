import { useId, useState } from 'react';
import { errorText } from '../api.js';
import { useT } from '../i18n.js';
import { fmt, fmtWallDate, formatDecimalInput, parseDecimalInput } from '../lib/format.js';
import { priceDate } from '../lib/energyCosts.js';
import { isTankMeter, supportsUtilityTariff } from '../lib/meters.js';
import { unitsFor } from '../lib/units.js';
import ContractDocument from './ContractDocument.jsx';
import { confirm } from './ConfirmDialog.jsx';
import Icon from './Icon.jsx';
import { MeterTile } from './MeterSettings.jsx';
import { useSettingsDetail } from './SettingsDetail.jsx';
import './EnergySettings.css';

function tariffField(meter) {
  if (meter.kind === 'gas' && !isTankMeter(meter)) return 'gasTariff';
  return supportsUtilityTariff(meter) ? 'utilityTariff' : null;
}

function TariffRow({ meter, onSelect }) {
  const t = useT();
  const field = tariffField(meter);
  const tariff = field && meter[field];
  const date = tariff && priceDate(tariff.validFrom);
  const rate = tariff && fmt(tariff.pricePerKwh ?? tariff.pricePerUnit, 5, 2);
  const unit = field === 'gasTariff' ? 'kWh' : unitsFor(meter.kind, t).unit;
  return (
    <button className="settings-row directory-row" type="button" onClick={onSelect}>
      <MeterTile meter={meter} />
      <span className="directory-label">
        {meter.name}
        <small className="muted">{date != null
          ? t('energy.since', { date: fmtWallDate(date) }) : t(`kind.${meter.kind}`)}</small>
      </span>
      <span className="directory-value">{tariff
        ? <>{rate}{tariff.wastewaterPricePerM3 > 0 && ` + ${fmt(tariff.wastewaterPricePerM3, 5, 2)}`} €/{unit}</>
        : t(field ? 'energy.addTariff' : 'contracts.title')}</span>
      <Icon name="ChevronRight" size={15} />
    </button>
  );
}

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
  const dirty = existing ? changed : Object.values(draft).some((value) => value !== '');
  const ocrFields = [...fields, 'validFrom'].map((name) => ({
    name, label: t(meter.kind === 'water' && name === 'pricePerUnit' ? 'energy.drinkingPrice' : `energy.${name}`, { unit }),
  }));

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

  function reset() {
    setManualDraft(draftValues(existing, fields));
    setError(null);
    clearSuggestions();
  }

  return (
    <>
      <form className="energy-tariff-form" onSubmit={submit} aria-busy={saving} aria-describedby={helpId}>
        <fieldset disabled={saving || stale}>
          <legend className="visually-hidden">{t('energy.tariffTitle')}</legend>
          {ocrFields.map(({ name, label }) => (
            <label key={name} className="settings-row tariff-field">
              <span>{label}</span>
              <input {...(name === 'validFrom' ? { type: 'date' } : { inputMode: 'decimal' })}
                required={!WASTEWATER_AMOUNTS.includes(name)} value={draft[name]} onChange={(event) => change(name, event.target.value)} />
            </label>
          ))}
        </fieldset>
        <p id={helpId} className="muted">{t(gas ? 'energy.tariffHint' : meter.kind === 'water' ? 'energy.waterHint' : 'energy.utilityHint')}</p>
        {result && <p className="settings-success" role="status">{t(result)}</p>}
        {error && <p className="banner error" role="alert">{errorText(error, t)}</p>}
        {(dirty || imported) && <>
          <p className="muted">{t('energy.historyHint')}</p>
          <div className="settings-actions tariff-actions">
            {imported && <button type="button" className="ghost" onClick={clearSuggestions} disabled={saving || stale}>{t('ocr.undo')}</button>}
            <button type="button" className="settings-link" onClick={reset} disabled={saving}>{t('settingsPage.reset')}</button>
            <button type="submit" className="primary" disabled={!valid || !changed || saving || stale}>{t('object.save')}</button>
          </div>
        </>}
      </form>
      <ContractDocument key={documentKey} meterId={meter.id} stale={stale} disabled={saving}
        ocrFields={ocrFields} onUseOcr={importSuggestions} onDocumentChanged={clearSuggestions} />
      {existing && <button type="button" className="ghost danger-text" onClick={remove} disabled={saving || stale}>
        {t('energy.removeTariff')}
      </button>}
    </>
  );
}

export default function EnergySettings({ object, meters, preferredMeterId, onSave, stale }) {
  const t = useT();
  const [meterId, setMeterId] = useState(preferredMeterId);
  const contractMeters = meters?.filter((item) => item.sub_of == null);
  const meter = contractMeters?.find(({ id }) => id === meterId);
  const field = meter && tariffField(meter);
  useSettingsDetail(meter?.name ?? null, () => setMeterId(null));

  if (object && !meters) return <p className="muted" role="status">{t('app.loading')}</p>;
  if (!contractMeters?.length) return <p className="muted">{t('energy.noPrimaryMeter')}</p>;
  return (
    <section className="settings-energy" aria-label={t('energy.settingsTitle')}>
      {!meter ? <div className="settings-directory">
        <h3 className="settings-heading">{t('energy.contractsFor', { name: object.name })}</h3>
        {contractMeters.map((item) => <TariffRow key={item.id} meter={item} onSelect={() => setMeterId(item.id)} />)}
        <p className="muted">{t('energy.selectMeter')}</p>
      </div> : field
        ? <TariffForm key={meter.id} meter={meter} field={field} stale={stale} onSave={onSave} />
        : <ContractDocument key={meter.id} meterId={meter.id} stale={stale} />}
    </section>
  );
}
