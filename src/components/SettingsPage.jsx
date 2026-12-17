import { useLayoutEffect, useRef, useState } from 'react';
import { errorText } from '../api.js';
import { useT } from '../i18n.js';
import { filterSettings, initials, SETTINGS, settingsGroups } from '../lib/settings.js';
import Icon from './Icon.jsx';
import { confirm } from './ConfirmDialog.jsx';
import { SettingsDetail } from './SettingsDetail.jsx';
import AppearanceSettings from './AppearanceSettings.jsx';
import MeterSettings from './MeterSettings.jsx';
import { BackupPanel } from './Panels.jsx';
import ReadingCsv from './ReadingCsv.jsx';
import AccessSettings from './AccessSettings.jsx';
import ApiSettings from './ApiSettings.jsx';
import WaterMigration from './WaterMigration.jsx';
import EnergySettings from './EnergySettings.jsx';
import DocumentLibrary from './DocumentLibrary.jsx';
import StorageSettings from './StorageSettings.jsx';
import './SettingsPage.css';

const mobileSettings = () => matchMedia('(max-width: 760px)').matches;

function SettingsNav({ groups, section, search, query, onQuery, onSelect, user, close }) {
  const t = useT();
  const results = filterSettings(groups, query, t);
  const filtered = query.trim() !== '';
  const menu = filtered ? [{ sections: results }] : groups;
  return (
    <aside className="settings-nav">
      <div className="settings-sidehead">
        <h2>{t('settings.title')}</h2>
        <button type="button" className="settings-icon mobile-only" aria-label={t('common.close')} onClick={close}>
          <Icon name="X" size={19} />
        </button>
      </div>
      <label className="settings-search">
        <Icon name="Search" size={15} />
        <input ref={search} type="search" autoComplete="off" placeholder={t('settingsPage.search')}
          aria-label={t('settingsPage.searchLabel')} aria-keyshortcuts="Control+k Meta+k"
          value={query} onChange={(e) => onQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && results.length && !e.nativeEvent.isComposing) {
              e.preventDefault();
              onSelect(results[0]);
            }
          }} />
        {!query && <kbd>{/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘ K' : 'Ctrl K'}</kbd>}
      </label>
      <nav aria-label={t('settingsPage.section')}>
        {!results.length && <p role="status" className="muted">{t('settingsPage.empty')}</p>}
        {menu.map(({ title, sections }) => sections.length > 0 && (filtered || sections[0] !== 'account') &&
          <div key={title ?? 'general'}>
            {title && <h3>{t('settingsPage.' + title)}</h3>}
            {sections.map((key) => (
              <button type="button" key={key} aria-current={section === key ? 'page' : undefined}
                onClick={() => onSelect(key)}>
                <Icon name={SETTINGS[key]} />{t('settingsPage.' + key)}
              </button>
            ))}
          </div>)}
      </nav>
      {user && <div className="settings-profile">
        <button type="button" onClick={() => onSelect('account')} aria-current={section === 'account' ? 'page' : undefined}>
          <span className="account-avatar">{initials(user)}</span>
          <span>{user.name || user.email}<small>{t(user.admin ? 'settingsPage.admin' : 'settingsPage.member')}</small></span>
          <Icon name="ChevronsUpDown" size={15} />
        </button>
      </div>}
    </aside>
  );
}

function Account({ auth, user, onSignOut, onSection }) {
  const t = useT();
  const provider = {
    'google-workspace-saml': t('settingsPage.sso'),
    'google-workspace': 'Google Workspace',
    'pocket-id': 'Pocket ID',
  }[auth.provider];
  return <section>
    <div className="settings-row settings-identity">
      <span className="account-avatar">{initials(user)}</span>
      <span>{user.name}<small>{user.email}</small></span>
    </div>
    <div className="settings-row">{t('settingsPage.provider')}<span>{provider || auth.provider}</span></div>
    <div className="settings-row">{t('settingsPage.access')}
      {user.admin ? <button className="settings-link" type="button" onClick={() => onSection('access')}>
        {t('settingsPage.admin')}<Icon name="ChevronRight" size={14} />
      </button> : <span>{t('settingsPage.member')}</span>}
    </div>
    <div className="settings-row"><button type="button" className="ghost" onClick={onSignOut}>
      <Icon name="LogOut" size={14} />{t('user.logout')}
    </button></div>
  </section>;
}

export default function SettingsPage(props) {
  const {
    section, onSection, prefs, onSavePrefs, density, object, meters, loadingObjects,
    onRestored, canManage, canBackup, canAdminister, canRecord, onImported, auth, user, onClose, error,
    waterReview, waterError, waterReceipt, waterStale, onRefreshWater, onWaterHistory,
    onSaveTariff, preferredMeterId, dataStale, signedIn, objects,
  } = props;
  const t = useT();
  const dialog = useRef(null);
  const search = useRef(null);
  const title = useRef(null);
  const panel = useRef(null);
  const [query, setQuery] = useState('');
  const [menu, setMenu] = useState(() => section === 'appearance' && mobileSettings());
  const [detail, setDetail] = useState(null);
  const [csv, setCsv] = useState(false);
  const [jobTarget, setJobTarget] = useState(null);
  const [draft, setDraft] = useState(prefs);
  const [spacing, setSpacing] = useState(density);
  const changed = spacing !== density || Object.keys(prefs).some((key) => prefs[key] !== draft[key]);
  const groups = settingsGroups({ canManage, canBackup, canAdminister, signedIn });
  const active = groups.some(({ sections }) => sections.includes(section)) ? section : 'appearance';

  useLayoutEffect(() => {
    const element = dialog.current;
    const opener = document.activeElement;
    element.showModal();
    return () => {
      element.close();
      opener?.focus?.({ preventScroll: true });
    };
  }, []);

  useLayoutEffect(() => {
    panel.current.scrollTop = 0;
    if (menu) dialog.current.querySelector('[aria-current="page"]')?.focus();
    else title.current.focus({ preventScroll: true });
  }, [active, detail, menu, csv]);

  function reset() {
    setDraft(prefs);
    setSpacing(density);
  }

  async function close() {
    if (!changed || await confirm(t('settingsPage.discard'), { confirmLabel: t('settingsPage.reset') })) onClose();
  }

  function select(key, id) {
    if (key === active) detail?.back();
    setMenu(false);
    setQuery('');
    setCsv(false);
    setJobTarget(key === 'jobs' ? id : null);
    onSection(key, key === 'jobs' ? undefined : id);
  }

  function back() {
    if (detail) detail.back();
    else if (csv) setCsv(false);
    else setMenu(true);
  }

  const nested = detail || csv;
  return (
    <dialog ref={dialog} className="settings-page" lang={prefs.lang} aria-label={t('settings.title')} data-density={spacing}
      onCancel={(event) => {
        event.preventDefault();
        if (query) setQuery('');
        else if (nested && !menu) back();
        else close();
      }}
      onClick={(event) => {
        if (event.target === dialog.current) close();
      }}
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
          event.preventDefault();
          if (mobileSettings()) setMenu(true);
          requestAnimationFrame(() => { search.current?.focus(); search.current?.select(); });
        }
      }}>
      <div className={menu ? 'settings-frame show-index' : 'settings-frame'}>
        <SettingsNav groups={groups} section={active} query={query} search={search}
          onQuery={setQuery} onSelect={select} user={user} close={close} />
        <div className="settings-body">
          <header className="settings-title">
            <button type="button" aria-label={t(nested ? 'settingsPage.back' : 'settingsPage.menu')}
              className={'settings-icon ' + (nested ? '' : 'mobile-only')} onClick={back}>
              <Icon name="ChevronLeft" size={18} />
            </button>
            <h1 ref={title} tabIndex={-1}>{detail?.title ?? t(csv ? 'csv.title' : 'settingsPage.' + active)}</h1>
            <button type="button" className="settings-icon" aria-label={t('common.close')} onClick={close}>
              <Icon name="X" size={19} />
            </button>
          </header>
          <div className="settings-panel" ref={panel}>
            {error && <p role="alert" className="banner error">{errorText(error, t)}</p>}
            {dataStale && <div role="alert" className="banner error">
              {t('err.data.stale')} <button type="button" onClick={() => location.reload()}>{t('data.reload')}</button>
            </div>}
            <SettingsDetail.Provider value={setDetail}>
              {active === 'appearance' && <AppearanceSettings draft={draft} setDraft={setDraft}
                spacing={spacing} setSpacing={setSpacing} changed={changed} onReset={reset}
                onSave={onSavePrefs} timeZone={object?.time_zone} />}
              {(active === 'meters' || active === 'objects') && !csv && (loadingObjects
                ? <p className="muted" role="status">{t('app.loading')}</p>
                : <MeterSettings key={active + ':' + object?.id} {...props} section={active}
                  onSection={select} onImport={() => setCsv(true)} />)}
              {active === 'energy' && <EnergySettings key={object?.id} object={object} meters={meters}
                preferredMeterId={preferredMeterId} onSave={onSaveTariff} stale={dataStale}
                onDocuments={(id) => select('documents', id)} />}
              {active === 'documents' && <DocumentLibrary key={object?.id} object={object} meters={meters}
                preferredMeterId={props.documentMeterId} stale={dataStale} onApplied={props.onDocumentApplied}
                defaultCurrency={prefs.currency} onStorage={canAdminister ? () => select('storage') : undefined} />}
              {active === 'storage' && <StorageSettings stale={dataStale} onCreateJob={(id) => select('jobs', id)} />}
              {(active === 'backup' || active === 'jobs') && <BackupPanel key={active} section={active}
                onSection={select} initialStorageId={jobTarget} onRestored={onRestored} canAdminister={canAdminister} />}
              {((active === 'backup' && !detail) || csv) && object && <ReadingCsv key={object.id} initialOpen={csv}
                object={object} canRecord={canRecord} onImported={onImported} />}
              {active === 'water' && <WaterMigration key={waterReview ? 'checked' : 'loading'}
                report={waterReview} error={waterError} receipt={waterReceipt} stale={waterStale}
                onRefresh={onRefreshWater} onHistory={onWaterHistory} />}
              {active === 'access' && <AccessSettings />}
              {active === 'api' && <ApiSettings signedIn={signedIn} objects={objects}
                currentId={object?.id} loading={loadingObjects} stale={dataStale} />}
              {active === 'account' && <Account user={user} auth={auth} onSignOut={props.onSignOut} onSection={select} />}
            </SettingsDetail.Provider>
          </div>
        </div>
      </div>
    </dialog>
  );
}
