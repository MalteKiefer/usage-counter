import { useState } from 'react';
import { errorText } from '../api.js';
import { previewDate } from '../lib/format.js';
import { useT } from '../i18n.js';
import { CURRENCIES, DATE_ORDERS, LANGUAGES, NUMBER_LOCALES } from '../lib/locale.js';
import Icon from './Icon.jsx';

function Choice({ label, value, options, onChange, hint }) {
  return (
    <label className="settings-row setting-choice" title={hint}>
      <span>{label}</span>
      <span>
        <select value={value} onChange={(event) => onChange(event.target.value)} aria-description={hint}>
          {options.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
        <Icon name="ChevronDown" size={14} />
      </span>
    </label>
  );
}

export default function AppearanceSettings({ draft, setDraft, spacing, setSpacing, changed, onSave, onReset, timeZone }) {
  const t = useT();
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [failure, setFailure] = useState(null);
  const regionNames = new Intl.DisplayNames(draft.lang, { type: 'region' });
  const currencyNames = new Intl.DisplayNames(draft.lang, { type: 'currency' });
  const decimal = new Intl.NumberFormat(draft.locale);
  const currency = new Intl.NumberFormat(draft.locale, { style: 'currency', currency: draft.currency });
  const choices = [
    ['lang', 'settings.lang', Object.entries(LANGUAGES).map(([code, lang]) => [code, lang.name])],
    ['locale', 'settings.numbers', NUMBER_LOCALES.map((code) => [code, regionNames.of(new Intl.Locale(code).region)])],
    ['dates', 'settings.dates', DATE_ORDERS.map((order) => [order, t('settingsPage.dateFormat.' + order)])],
    ['currency', 'settingsPage.currency', CURRENCIES.map((code) => [code, currencyNames.of(code) + ' (' + code + ')'])],
  ];

  async function submit(event) {
    event.preventDefault();
    if (!changed || saving) return;
    setSaving(true);
    setFailure(null);
    try {
      await onSave(draft, spacing);
      setSaved(true);
    } catch (error) {
      setFailure(error);
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="appearance" onSubmit={submit} aria-busy={saving}>
      <fieldset disabled={saving}>
        <legend className="visually-hidden">{t('settingsPage.appearance')}</legend>
        {choices.map(([key, label, options]) => (
          <Choice key={key} label={t(label)} options={options} value={draft[key]}
            hint={key === 'currency' ? t('settings.defaultCurrency') : undefined}
            onChange={(value) => {
              setDraft({ ...draft, [key]: value });
              setSaved(false);
              setFailure(null);
            }} />
        ))}
        <div className="settings-row">
          {t('settingsPage.spacing')}
          <div className="spacing-toggle" role="group" aria-label={t('settingsPage.spacing')}>
            {['compact', 'normal'].map((value) => (
              <button key={value} type="button" aria-pressed={spacing === value}
                onClick={() => { setSpacing(value); setSaved(false); }}>
                <Icon name={value === 'compact' ? 'AlignJustify' : 'AlignCenter'} size={15} />
                {t('settingsPage.' + value)}
              </button>
            ))}
          </div>
        </div>
      </fieldset>
      <div className="format-preview">
        <div className="settings-heading"><h3>{t('settingsPage.preview')}</h3><small>{t('settingsPage.example')}</small></div>
        <dl aria-live="polite">
          <div>
            <dt><span className="settings-tile" data-kind="water"><Icon name="Droplet" size={19} /></span>{t('kind.water')}</dt><dd>{previewDate(draft.dates, timeZone)}</dd>
          </div>
          <div><dt>{t('col.meter')}</dt><dd>{decimal.format(819.081)} m³</dd></div>
          <div><dt>{t('settingsPage.cost')}</dt><dd>{currency.format(47.82)}</dd></div>
        </dl>
      </div>
      {failure && <p className="banner error" role="alert">{errorText(failure, t)}</p>}
      {saved && !changed && <p className="settings-success" role="status">{t('settingsPage.saved')}</p>}
      {changed && <div className="settings-actions appearance-actions">
        <small>{t('settingsPage.unsaved')}</small>
        <button type="button" className="settings-link" onClick={() => {
          setFailure(null);
          onReset();
        }} disabled={saving}>{t('settingsPage.reset')}</button>
        <button type="submit" className="primary" disabled={saving}>{t('common.save')}</button>
      </div>}
    </form>
  );
}
