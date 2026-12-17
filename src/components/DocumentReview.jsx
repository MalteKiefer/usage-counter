import { useState } from 'react';
import { applyDocument } from '../api.js';
import { useT } from '../i18n.js';
import {
  documentReview, documentUnit, draftValues, reviewModes, tariffAmounts, tariffField, WASTEWATER_AMOUNTS,
} from '../lib/documents.js';
import { fmt, fmtDateTime, fmtMoney, fmtWallDate, formatDecimalInput, parseQuantity } from '../lib/format.js';
import { CURRENCIES } from '../lib/locale.js';
import { isTankMeter, isWoodFuel } from '../lib/meters.js';
import { observationChoices } from '../lib/time.js';
import { unitsFor } from '../lib/units.js';
import { useSubmit } from '../lib/useSubmit.js';
import { confirm } from './ConfirmDialog.jsx';
import ContractOcr from './ContractOcr.jsx';
import QuantityField from './QuantityField.jsx';

function DeliveryFields({ meter, zone, draft, change, times }) {
  const t = useT();
  const unit = documentUnit(meter);
  const wood = isWoodFuel(meter.kind);
  const meterUnit = unitsFor(meter.kind, t).unit;
  return <>
    <label>{t('documents.deliveryDate')}
      <input type="date" value={draft.deliveryDate} required onChange={(event) => change('deliveryDate', event.target.value)} />
    </label>
    <label>{t('documents.time', { zone: zone || Intl.DateTimeFormat().resolvedOptions().timeZone })}
      <input type="time" value={draft.time} required onChange={(event) => change('time', event.target.value)} />
    </label>
    {draft.time && draft.deliveryDate && !times.length && <p className="b2-wide danger-text" role="alert">{t('form.gapTime')}</p>}
    {times.length > 1 && <label className="b2-wide">{t('form.repeatedTime')}
      <select value={draft.choice} onChange={(event) => change('choice', event.target.value)} required>
        <option value="">{t('form.chooseTime')}</option>
        {times.map((candidate, i) => <option key={candidate} value={candidate}>
          {t(i === 0 ? 'form.earlierTime' : 'form.laterTime', { utc: candidate.slice(11, 16) })}
        </option>)}
      </select>
    </label>}
    <QuantityField label={t(wood ? 'stock.deliveryCounter' : 'form.refillMeter', { unit: meterUnit })} unit={meterUnit}
      value={draft.meter} onChange={(value) => change('meter', value)} />
    <QuantityField label={t(wood ? 'stock.levelAfter' : 'form.levelAfter', { unit })} unit={unit}
      value={draft.levelAfter} onChange={(value) => change('levelAfter', value)} />
    <label className="b2-wide">{t('form.note')}
      <input maxLength={200} value={draft.note} onChange={(event) => change('note', event.target.value)} />
    </label>
  </>;
}

function tariffLabels(meter, t) {
  const unit = documentUnit(meter);
  return [...tariffAmounts(meter), 'validFrom'].map((name) => ({
    name, label: t(meter.kind === 'water' && name === 'pricePerUnit' ? 'energy.drinkingPrice' : 'energy.' + name, { unit }),
  }));
}

export function ReviewedValues({ item, meter, zone }) {
  const t = useT();
  const review = item.review ?? {};
  const quantity = review.refill?.liters ?? review.quantity;
  const total = review.refill?.total_eur ?? review.total;
  const currency = review.refill?.currency ?? review.currency;
  const rows = [
    ['documents.provider', item.provider ?? review.provider],
    ['documents.invoiceDate', review.invoiceDate && fmtWallDate(Date.parse(review.invoiceDate))],
    ['form.dateTime', review.refill && fmtDateTime(review.refill.filled_at, zone)],
    ['documents.quantity', quantity && fmt(quantity, 4) + ' ' + review.unit],
    ['documents.total', total != null && fmtMoney(total, currency)],
    ['documents.average', total != null && quantity && fmt(total / quantity, 5, 2) + ' ' + currency + '/' + review.unit],
  ].filter(([, value]) => value).map(([name, value]) => [t(name), value]);
  if (review.tariff) {
    for (const { name, label } of tariffLabels(meter, t)) {
      const amount = review.tariff[name];
      if (amount != null) rows.push([label, name === 'validFrom' ? fmtWallDate(Date.parse(amount)) : fmt(amount, 6)]);
    }
  }
  return <section className="backup-other">
    <h3>{t(review.refill ? 'documents.deliverySaved' : review.tariff ? 'documents.tariffSaved' : 'documents.reviewed')}</h3>
    {rows.map(([label, value]) => <div key={label} className="settings-row">{label}<strong>{value}</strong></div>)}
  </section>;
}

export default function DocumentReview({ item, meter, zone, stale, onSaved, defaultCurrency }) {
  const t = useT();
  const unit = documentUnit(meter);
  const modes = reviewModes(meter, item.kind);
  const [mode, setMode] = useState(item.kind === 'invoice' ? 'metadata' : modes.at(-1));
  const [revision, setRevision] = useState(null);
  const initialDraft = () => ({
    provider: '', invoiceDate: '', total: '', quantity: '', currency: mode === 'tariff' ? 'EUR' : defaultCurrency,
    deliveryDate: '', time: '', choice: '', meter: '', levelAfter: '', note: '',
    ...draftValues(meter[tariffField(meter)], tariffAmounts(meter)),
  });
  const [draft, setDraft] = useState(initialDraft);
  const wall = draft.deliveryDate + 'T' + draft.time;
  const times = observationChoices(wall, zone);
  const filledAt = times.length === 1 ? (zone ? times[0] : wall) : times.includes(draft.choice) ? draft.choice : '';
  const tariff = tariffLabels(meter, t);
  const ocrFields = [
    { name: 'provider', label: t('documents.provider') },
    { name: 'invoiceDate', label: t('documents.invoiceDate') },
    { name: 'quantity', label: t('documents.quantity') + ' (' + unit + ')' },
    { name: 'total', label: t('documents.total') },
    ...(isTankMeter(meter) ? [{ name: 'unitPrice', label: t('documents.unitPrice', { unit }), reference: true }] : []),
    ...(mode === 'refill' ? [{ name: 'deliveryDate', label: t('documents.deliveryDate') }] : []),
    ...(mode === 'tariff' ? tariff : []),
  ];
  const { submit, error, saving, fail, clearError } = useSubmit(async (review) => {
    const accepted = await confirm(t('documents.confirm.' + mode, { meter: meter.name }), {
      title: t('documents.action.' + mode), confirmLabel: t('documents.apply'),
    });
    if (!accepted) return;
    const updated = await applyDocument(item.id, { ...review, confirmed: true });
    onSaved(updated);
  });
  const locked = stale || saving;
  const price = parseQuantity(draft.total) / parseQuantity(draft.quantity);

  function change(name, value) {
    clearError();
    const reset = name === 'deliveryDate' || name === 'time';
    setDraft({ ...draft, [name]: value, ...(reset ? { choice: '' } : {}) });
  }

  function importValues(values, source) {
    clearError();
    setRevision(source);
    const imported = Object.fromEntries(Object.entries(values).map(([name, value]) =>
      [name, typeof value === 'number' ? formatDecimalInput(value) : value]));
    setDraft({ ...draft, ...imported, choice: '' });
  }

  function save(event) {
    event.preventDefault();
    if (locked) return;
    const { error, review } = documentReview(meter, item.kind, mode, draft, filledAt, revision);
    if (error) fail(t(error));
    else submit(review);
  }

  return <section className="backup-other">
    <h3>{t('documents.review')}</h3>
    {modes.length > 1 && <label className="settings-row">{t('documents.action')}
      <select value={mode} disabled={locked} onChange={(event) => { setMode(event.target.value); clearError(); }}>
        {modes.map((value) => <option key={value} value={value}>{t('documents.action.' + value)}</option>)}
      </select>
    </label>}
    <ContractOcr documentId={item.id} fields={ocrFields} stale={stale} disabled={locked} onUse={importValues} />
    {revision && <div className="settings-actions">
      <p className="settings-success" role="status">{t('documents.imported')}</p>
      <button type="button" className="settings-link" disabled={locked} onClick={() => {
        setDraft(initialDraft());
        setRevision(null);
        clearError();
      }}>{t('documents.reset')}</button>
    </div>}
    <form className="b2-editor document-form" onSubmit={save} aria-busy={saving}>
      <fieldset disabled={locked}>
        <label>{t('documents.provider')}
          <input value={draft.provider} maxLength={120} onChange={(event) => change('provider', event.target.value)} />
        </label>
        <label>{t('documents.invoiceDate')}
          <input type="date" value={draft.invoiceDate} onChange={(event) => change('invoiceDate', event.target.value)} />
        </label>
        <QuantityField label={t('documents.total') + ' (' + draft.currency + ')'} unit={draft.currency}
          value={draft.total} onChange={(value) => change('total', value)} />
        <label>{t('form.refillCurrency')}
          <select value={draft.currency} onChange={(event) => change('currency', event.target.value)}>
            {CURRENCIES.map((code) => <option key={code}>{code}</option>)}
          </select>
        </label>
        <QuantityField label={t('documents.quantity') + ' (' + unit + ')'} unit={unit} required={mode === 'refill'}
          value={draft.quantity} onChange={(value) => change('quantity', value)} />
        {Number.isFinite(price) && price >= 0 && <p className="document-price" role="status">
          {t('documents.average')}<strong>{fmt(price, 5, 2)} {draft.currency}/{unit}</strong>
        </p>}
      </fieldset>
      {mode === 'refill' && isTankMeter(meter) && <fieldset disabled={locked}>
        <DeliveryFields meter={meter} zone={zone} draft={draft} change={change} times={times} />
      </fieldset>}
      {mode === 'tariff' && <fieldset disabled={locked}>
        <p className="muted b2-wide">{t('documents.tariffHint')}</p>
        {tariff.map(({ name, label }) => <label key={name}>{label}
          <input {...(name === 'validFrom' ? { type: 'date' } : { inputMode: 'decimal' })}
            required={!WASTEWATER_AMOUNTS.includes(name)} value={draft[name]} onChange={(event) => change(name, event.target.value)} />
        </label>)}
      </fieldset>}
      {mode === 'metadata' && <p className="muted">{t('documents.metadataRequired')}</p>}
      {error && <p role="alert" className="banner error">{error}</p>}
      <div className="inline b2-form-actions">
        <button type="submit" className="primary" disabled={locked}>{t(saving ? 'common.saving' : 'documents.action.' + mode)}</button>
      </div>
    </form>
  </section>;
}
