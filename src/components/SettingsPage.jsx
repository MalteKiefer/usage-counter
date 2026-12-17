import { useId, useRef, useState } from 'react';
import { errorText } from '../api.js';
import { previewDate } from '../lib/format.js';
import { useT } from '../i18n.js';
import { CURRENCIES, DATE_ORDERS, LANGUAGES, NUMBER_LOCALES } from '../lib/locale.js';
import { BackupPanel, MeterPanel, ObjectPanel } from './Panels.jsx';
import ReadingCsv from './ReadingCsv.jsx';
import AccessSettings from './AccessSettings.jsx';
import ApiSettings from './ApiSettings.jsx';
import WaterMigration from './WaterMigration.jsx';
import EnergySettings from './EnergySettings.jsx';
import './SettingsPage.css';

function AppearanceSettings({ prefs, draft, setDraft, onSavePrefs, timeZone }) {
  const t = useT();
  const previewId = useId();
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState(null);
  const [error, setError] = useState(null);
  const hasChanges = Object.keys(prefs).some((key) => prefs[key] !== draft[key]);
  const regionNames = new Intl.DisplayNames(draft.lang, { type: 'region' });
  const currencyNames = new Intl.DisplayNames(draft.lang, { type: 'currency' });
  const decimal = new Intl.NumberFormat(draft.locale);
  const currency = new Intl.NumberFormat(draft.locale, { style: 'currency', currency: draft.currency });

  function change(key, value) {
    setDraft({ ...draft, [key]: value });
    setError(null);
    setMessage(null);
  }

  async function submit(event) {
    event.preventDefault();
    if (!hasChanges || saving) return;
    setError(null);
    setMessage(null);
    setSaving(true);
    try {
      await onSavePrefs(draft);
      setMessage('settingsPage.saved');
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  }

  function reset() {
    setDraft(prefs);
    setError(null);
    setMessage(null);
  }

  return (
    <form className="settings-appearance" onSubmit={submit} aria-busy={saving}>
      <h2>{t('settingsPage.appearance')}</h2>
      <div className="settings-appearance-grid">
        <div className="settings-fields">
          <label className="settings-field">
            <span>{t('settings.lang')}</span>
            <select value={draft.lang} onChange={(event) => change('lang', event.target.value)} disabled={saving}>
              {Object.entries(LANGUAGES).map(([code, lang]) => <option key={code} value={code}>{lang.name}</option>)}
            </select>
          </label>
          <label className="settings-field">
            <span>{t('settings.numbers')}</span>
            <select value={draft.locale} onChange={(event) => change('locale', event.target.value)} disabled={saving}>
              {NUMBER_LOCALES.map((locale) => (
                <option key={locale} value={locale}>{regionNames.of(new Intl.Locale(locale).region)}</option>
              ))}
            </select>
          </label>
          <label className="settings-field">
            <span>{t('settings.dates')}</span>
            <select value={draft.dates} onChange={(event) => change('dates', event.target.value)} disabled={saving}>
              {DATE_ORDERS.map((order) => <option key={order} value={order}>{t(`settingsPage.dateFormat.${order}`)}</option>)}
            </select>
          </label>
          <label className="settings-field">
            <span>{t('settings.defaultCurrency')}</span>
            <select value={draft.currency} onChange={(event) => change('currency', event.target.value)} disabled={saving}>
              {CURRENCIES.map((code) => <option key={code} value={code}>{currencyNames.of(code)} ({code})</option>)}
            </select>
          </label>
        </div>

        <aside className="settings-preview" aria-labelledby={previewId}>
          <h3 id={previewId}>{t('settingsPage.preview')}</h3>
          <dl aria-live="polite">
            <div><dt>{t('col.date')}</dt><dd>{previewDate(draft.dates, timeZone)}</dd></div>
            <div><dt>{t('col.meter')}</dt><dd>{decimal.format(1234.5)} m³</dd></div>
            <div><dt>{t('settingsPage.amount')}</dt><dd>{currency.format(1234.5)}</dd></div>
          </dl>
        </aside>
      </div>

      <div className="settings-actions">
        <button type="submit" className="primary" disabled={!hasChanges || saving}>{t('settingsPage.save')}</button>
        <button type="button" className="ghost" onClick={reset} disabled={!hasChanges || saving}>{t('settingsPage.reset')}</button>
        {message && <span className="settings-success" role="status">{t(message)}</span>}
      </div>
      {error && <p className="banner error" role="alert">{errorText(error, t)}</p>}
    </form>
  );
}

function MeterSettings({
  object, meters, onSaveObject, onDeleteObject, onAddMeter, onUpdateMeter, onDeleteMeter,
  canManage, canCreateObject, startWithMeterForm, onFirstMeterAdded,
}) {
  const t = useT();
  const createDetails = useRef(null);
  const [firstMeter, setFirstMeter] = useState(null);

  function closeCreate() {
    const details = createDetails.current;
    if (!details) return;
    details.open = false;
    details.querySelector('summary')?.focus();
  }

  async function addMeter(values) {
    const first = meters.length === 0;
    const created = await onAddMeter(values);
    if (first) setFirstMeter(created);
  }

  if (!object && !canCreateObject) return <p className="muted">{t('app.askForAccess')}</p>;
  const showMeterFirst = Boolean(object && (startWithMeterForm || meters?.length === 0 || firstMeter));
  const meterManagement = object && (meters ? (
    <div key="meters" className="settings-meter-block">
      {firstMeter && meters.some((item) => item.id === firstMeter.id) && onFirstMeterAdded && <div className="settings-next">
        <p role="status">{t('settingsPage.firstMeterAdded', { name: firstMeter.name })}</p>
        <button type="button" className="primary" onClick={() => onFirstMeterAdded(firstMeter)}>
          {t('overview.addFirst')}
        </button>
      </div>}
      <MeterPanel
        meters={meters}
        onAdd={canManage ? addMeter : undefined}
        onUpdate={canManage ? onUpdateMeter : undefined}
        onDelete={canManage ? onDeleteMeter : undefined}
      />
    </div>
  ) : (
    <p key="meters" className="muted" role="status">{t('app.loading')}</p>
  ));

  return (
    <div className="settings-management">
      {showMeterFirst && meterManagement}
      {(object ? canManage : canCreateObject) && (
        <ObjectPanel key={object ? `${object.id}:${object.name}:${object.time_zone}` : 'new'} object={object} onSave={onSaveObject} onDelete={canCreateObject ? onDeleteObject : undefined} />
      )}
      {object && canCreateObject && (
        <details className="settings-create" ref={createDetails}>
          <summary>{t('object.new')}</summary>
          <ObjectPanel onSave={onSaveObject} onClose={closeCreate} showHeading={false} />
        </details>
      )}
      {!showMeterFirst && meterManagement}
    </div>
  );
}

export default function SettingsPage({
  section, onSection, prefs, onSavePrefs, draft, setDraft, object, meters, loadingObjects,
  onSaveObject, onDeleteObject, onAddMeter, onUpdateMeter, onDeleteMeter, onRestored,
  startWithMeterForm = false, onFirstMeterAdded, canManage = true, canCreateObject = true,
  canBackup = true, canAdminister = false, canRecord = true, onImported,
  waterReview, waterError, waterReceipt, waterStale, onRefreshWater, onWaterHistory,
  onSaveTariff, preferredMeterId, dataStale, signedIn, objects,
}) {
  const t = useT();
  const headingId = useId();
  const sections = ['appearance', 'meters'];
  if (canManage) sections.push('energy');
  if (canBackup) sections.push('backup', 'water');
  if (canAdminister) sections.push('access');
  sections.push('api');
  const activeSection = sections.includes(section) ? section : 'appearance';

  return (
    <section className="settings-page" aria-labelledby={headingId}>
      <h1 id={headingId}>{t('settings.title')}</h1>
      <nav className="settings-nav" aria-label={t('settingsPage.section')}>
        <label>
          {t('settingsPage.section')}
          <select value={activeSection} onChange={(event) => onSection(event.target.value)}>
            {sections.map((item) => (
              <option key={item} value={item}>{t(`settingsPage.${item}`)}</option>
            ))}
          </select>
        </label>
        {sections.map((item) => (
          <button key={item} type="button" aria-current={activeSection === item ? 'page' : undefined} onClick={() => onSection(item)}>
            {t(`settingsPage.${item}`)}
          </button>
        ))}
      </nav>

      <div className="card settings-content">
        {activeSection === 'appearance' && <AppearanceSettings timeZone={object?.time_zone} prefs={prefs} draft={draft} setDraft={setDraft} onSavePrefs={onSavePrefs} />}
        {activeSection === 'meters' && (loadingObjects ? <p className="muted" role="status">{t('app.loading')}</p> : (
          <MeterSettings
            key={`management:${object?.id ?? 'new'}`}
            object={object}
            meters={meters}
            onSaveObject={onSaveObject}
            onDeleteObject={onDeleteObject}
            onAddMeter={onAddMeter}
            onUpdateMeter={onUpdateMeter}
            onDeleteMeter={onDeleteMeter}
            startWithMeterForm={startWithMeterForm}
            onFirstMeterAdded={onFirstMeterAdded}
            canManage={canManage}
            canCreateObject={canCreateObject}
          />
        ))}
        {activeSection === 'meters' && object && <ReadingCsv key={`reading-csv:${object.id}`} object={object} canRecord={canRecord} onImported={onImported} />}
        {activeSection === 'energy' && <EnergySettings key={`energy:${object?.id ?? 'new'}`}
          object={object} meters={meters} preferredMeterId={preferredMeterId} onSave={onSaveTariff} stale={dataStale}
        />}
        {activeSection === 'backup' && <BackupPanel onRestored={onRestored} canAdminister={canAdminister} />}
        {activeSection === 'water' && <WaterMigration key={waterReview ? 'checked' : 'loading'}
          report={waterReview}
          error={waterError}
          receipt={waterReceipt}
          stale={waterStale}
          onRefresh={onRefreshWater}
          onHistory={onWaterHistory}
        />}
        {activeSection === 'access' && <AccessSettings />}
        {activeSection === 'api' && <ApiSettings signedIn={signedIn} objects={objects}
          currentId={object?.id} loading={loadingObjects} stale={dataStale} />}
      </div>
    </section>
  );
}
