import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  correctReading,
  createMeter,
  createObject,
  createReadings,
  createRefill,
  createTankLevel,
  deleteMeter,
  deleteObject,
  deleteReading,
  deleteRefill,
  deleteTankLevel,
  fetchMeters,
  fetchObjects,
  fetchReadings,
  fetchRefills,
  fetchTankLevels,
  fetchWaterMigration,
  logout,
  savePreferences,
  updateGasTariff,
  updateUtilityTariff,
  updateMeter,
  updateObject,
  errorText,
} from './api.js';
import Icon from './components/Icon.jsx';
import LoginScreen from './components/LoginScreen.jsx';
import { ConfirmProvider, confirm } from './components/ConfirmDialog.jsx';
import { forgetWaterMigrationReceipt, loadWaterMigrationReceipt } from './components/WaterMigration.jsx';
import { I18nContext, translator } from './i18n.js';
import { KWH_KINDS } from './lib/meters.js';
import { balanceMeters } from './lib/energyFlow.js';
import { initials } from './lib/settings.js';
import { loadDensity, saveDensity, loadPrefs, loadSelectedObject, savePrefs, saveSelectedObject } from './lib/prefs.js';
import { serial } from './lib/queue.js';
import { observeSession } from './lib/session.js';
import { setFormatPrefs } from './lib/format.js';
import MeterView from './views/MeterView.jsx';

const REPO_URL = 'https://github.com/MalteKiefer/usage-counter';

const RANGES = [
  { label: 'range.30', days: 30 },
  { label: 'range.90', days: 90 },
  { label: 'range.120', days: 120 },
  { label: 'range.365', days: 365 },
  { label: 'range.all', days: null },
];

function rangeFromLocation() {
  const params = new URLSearchParams(location.search);
  const month = params.get('month');
  if (/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month)) return { month, days: null };
  return RANGES.find((range) => range.days === Number(params.get('days'))) ?? RANGES.at(-1);
}

function setPeriod(url, range) {
  url.searchParams.delete('month');
  url.searchParams.delete('days');
  if (range.month) url.searchParams.set('month', range.month);
  else if (range.days) url.searchParams.set('days', range.days);
}

const DELETE_ENDPOINTS = {
  readings: deleteReading,
  refills: deleteRefill,
  'tank-levels': deleteTankLevel,
};

const SettingsPage = lazy(() => import('./components/SettingsPage.jsx'));

const NAVIGATION = [
  { page: 'overview', icon: 'House', label: 'nav.overview' },
  { page: 'meters', icon: 'Gauge', label: 'nav.meters' },
  { page: 'history', icon: 'History', label: 'nav.history' },
  { page: 'settings-documents', icon: 'FileText', label: 'settingsPage.documents' },
  { page: 'settings', icon: 'Settings', label: 'settings.title' },
];

const PATHS = {
  overview: '/',
  meters: '/meters',
  history: '/history',
  settings: '/settings',
  'settings-meters': '/settings/meters',
  'settings-objects': '/settings/objects',
  'settings-jobs': '/settings/jobs',
  'settings-account': '/settings/account',
  'settings-backup': '/settings/backup',
  'settings-access': '/settings/access',
  'settings-api': '/settings/api',
  'settings-water': '/settings/water',
  'settings-energy': '/settings/energy',
  'settings-documents': '/settings/documents',
  'settings-storage': '/settings/storage',
};

const SETTINGS_PAGES = {
  objects: 'settings-objects', jobs: 'settings-jobs', account: 'settings-account',
  appearance: 'settings', meters: 'settings-meters', backup: 'settings-backup', access: 'settings-access',
  documents: 'settings-documents', storage: 'settings-storage',
  water: 'settings-water', energy: 'settings-energy', api: 'settings-api',
};

function pageFromLocation() {
  const path = window.location.pathname.replace(/\/$/, '') || '/';
  if (path === '/settings/b2') return 'settings-jobs';
  return Object.keys(PATHS).find((page) => PATHS[page] === path) ?? 'overview';
}

function sectionFor(page) {
  return Object.keys(SETTINGS_PAGES).find((key) => SETTINGS_PAGES[key] === page);
}

function backgroundPage() {
  const page = pageFromLocation();
  if (!sectionFor(page)) return page;
  const from = window.history.state?.underlay;
  return from === 'meters' || from === 'history' ? from : 'overview';
}

async function loadObjectData(id) {
  const [meters, readings, refills, levels] = await Promise.all([
    fetchMeters(id),
    fetchReadings(id),
    fetchRefills(id),
    fetchTankLevels(id),
  ]);
  return { meters, readings, refills, levels };
}

// No data may load before the server confirms the session, so the check runs first.
export default function App() {
  const [session, setSession] = useState(null);
  const [sessionError, setSessionError] = useState(null);
  const [checking, setChecking] = useState(false);
  const t = translator(loadPrefs().lang);

  useEffect(() => observeSession({
    checking: () => setChecking(true),
    ready: (next) => {
      setSessionError(null);
      setChecking(next.auth.enabled && document.visibilityState === 'hidden');
      setSession(next);
    },
    ended: (auth) => {
      forgetWaterMigrationReceipt();
      saveSelectedObject(null);
      setSessionError(null);
      setChecking(false);
      setSession({ auth: { ...auth, enabled: true }, user: null });
    },
    failed: setSessionError,
  }), []);

  if (session?.auth.enabled && !session.user) {
    return (
      <I18nContext.Provider value={t}>
        <LoginScreen provider={session.auth.provider} />
      </I18nContext.Provider>
    );
  }
  return <>
    {sessionError ? <div className="banner error" role="alert">
      {errorText(sessionError, t)}{' '}
      <button type="button" onClick={() => window.location.reload()}>{t('data.reload')}</button>
    </div> : (!session || checking) && <p className="app-loading" role="status">{t('app.loading')}</p>}
    {session && <div hidden={checking || Boolean(sessionError)}>
      <Main key={session.access} user={session.user} auth={session.auth} />
    </div>}
  </>;
}

function Main({ user, auth }) {
  const [prefs, setPrefs] = useState(() => user?.prefs ?? loadPrefs());
  const [density, setDensity] = useState(loadDensity);
  // Preference saves go out in order, so the last change is the one the server keeps.
  const [queuePrefs] = useState(serial);
  // Formatted labels also depend on the date and number preferences.
  const t = useMemo(() => translator(prefs.lang), [prefs]);
  setFormatPrefs(prefs);

  const [objects, setObjects] = useState(null);
  const [objectId, setObjectId] = useState(loadSelectedObject);
  const [loaded, setLoaded] = useState(null);
  const [meterId, setMeterId] = useState(() => Number(new URLSearchParams(location.search).get('meter')) || null);
  const [detail, setDetail] = useState(() => new URLSearchParams(location.search).has('room'));
  const [entryTab, setEntryTab] = useState('reading');
  const [flowView, setFlowView] = useState(() => new URLSearchParams(location.search).get('view'));
  const [range, setRange] = useState(rangeFromLocation);
  const [page, setPage] = useState(backgroundPage);
  const [settingsSection, setSettingsSection] = useState(() => sectionFor(pageFromLocation()));
  const [settingsMeter, setSettingsMeter] = useState(null);
  const [stale, setStale] = useState(false);
  const [waterReview, setWaterReview] = useState(null);
  const [waterError, setWaterError] = useState(null);
  const [waterDismissed, setWaterDismissed] = useState(false);
  const [waterRevision, setWaterRevision] = useState(0);
  const [waterReceipt] = useState(loadWaterMigrationReceipt);
  const [error, setError] = useState(null);
  const content = useRef(null);
  const focusPage = useRef(false);
  const objectLoader = useRef(null);
  const objectListRequest = useRef(0);

  const activePage = settingsSection === 'documents' ? 'settings-documents' : settingsSection ? 'settings' : page;

  useEffect(() => {
    const readLocation = () => {
      const section = sectionFor(pageFromLocation());
      setSettingsSection(section);
      setSettingsMeter(null);
      setPage(backgroundPage());
      // A settings entry overlays the existing view. Keep the form and scroll position.
      if (section || settingsSection) return;
      focusPage.current = true;
      const query = new URLSearchParams(location.search);
      setMeterId(Number(query.get('meter')) || null);
      setDetail(query.has('room'));
      setFlowView(query.get('view'));
      setRange(rangeFromLocation());
      setEntryTab('reading');
    };
    window.addEventListener('popstate', readLocation);
    return () => window.removeEventListener('popstate', readLocation);
  }, [settingsSection]);

  useEffect(() => {
    if (focusPage.current) {
      focusPage.current = false;
      content.current?.focus();
      window.scrollTo(0, 0);
    }
  }, [page, detail, meterId]);

  function navigate(nextPage, nextMeter = meter?.id, room = false, tab = 'reading', view = null) {
    const url = new URL(PATHS[nextPage], location.origin);
    if (nextMeter) url.searchParams.set('meter', nextMeter);
    const section = sectionFor(nextPage);
    const scope = section ? flowView : view;
    if (scope) url.searchParams.set('view', scope);
    setPeriod(url, range);
    if (section ? detail : room) url.searchParams.set('room', '1');
    if (section) {
      // Only opening settings adds a history entry. Sections replace that entry.
      const state = settingsSection ? window.history.state : { underlay: page };
      window.history[settingsSection ? 'replaceState' : 'pushState'](state, '', url);
      setSettingsSection(section);
      setSettingsMeter(section === 'documents' || (!settingsSection && section === 'energy') ? nextMeter : null);
      return;
    }
    if (url.href !== location.href) {
      const state = room && energyScope ? { returnToBalance: true } : null;
      window.history[settingsSection ? 'replaceState' : 'pushState'](state, '', url);
    }
    setSettingsSection(undefined);
    setMeterId(nextMeter ?? null);
    setDetail(room);
    setFlowView(view);
    setEntryTab(tab);
    focusPage.current = true;
    setPage(nextPage);
  }

  function closeSettings() {
    if (window.history.state?.underlay) window.history.back();
    else navigate(page, meterId, detail, entryTab);
  }

  function followLink(event, nextPage) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (nextPage === 'overview' && hasEnergy) navigate(nextPage, null);
    else navigate(nextPage);
  }

  useEffect(() => {
    const changed = () => setStale(true);
    window.addEventListener('usage-data-stale', changed);
    return () => window.removeEventListener('usage-data-stale', changed);
  }, []);

  const object = objects?.find((o) => o.id === objectId) ?? null;
  const activeObjectId = object?.id ?? null;
  const scoped = auth.accessMode === 'scoped';
  const canManage = !scoped || user?.admin || object?.role === 'manager';
  const canRecord = canManage || object?.role === 'recorder';
  const canCreateObject = !auth.enabled || Boolean(user?.admin);
  const canStart = object ? canManage : canCreateObject;
  const canBackup = !auth.enabled || Boolean(user?.admin);
  const canCheckWater = canBackup && objects !== null;
  useEffect(() => {
    if (waterReceipt && canBackup) forgetWaterMigrationReceipt();
  }, [waterReceipt, canBackup]);

  useEffect(() => {
    if (!canCheckWater) return undefined;
    let active = true;
    fetchWaterMigration().then((report) => {
      if (active) setWaterReview(report);
    }).catch((failure) => {
      if (active) setWaterError(failure);
    });
    return () => { active = false; };
  }, [canCheckWater, waterRevision]);

  function refreshWaterReview() {
    if (!canCheckWater) return;
    setWaterReview(null);
    setWaterError(null);
    setWaterRevision((revision) => revision + 1);
  }

  function showWaterHistory(reviewObjectId, reviewMeterId) {
    setObjectId(reviewObjectId);
    navigate('history', reviewMeterId);
  }
  const data = loaded?.id === activeObjectId ? loaded.data : null;
  const meter = data?.meters.find((m) => m.id === meterId) ?? data?.meters[0] ?? null;

  useEffect(() => {
    document.documentElement.lang = prefs.lang;
    const label = NAVIGATION.find((item) => item.page === activePage).label;
    document.title = `${t(label)} | ${t('app.title')}`;
  }, [activePage, prefs.lang, t]);

  const refreshObjects = useCallback((preferredId) => {
    const request = ++objectListRequest.current;
    return fetchObjects()
      .then((rows) => {
        if (request !== objectListRequest.current) return;
        setObjects(rows);
        setObjectId((current) => {
          const selected = preferredId ?? current;
          return rows.some((o) => o.id === selected) ? selected : (rows[0]?.id ?? null);
        });
      })
      .catch((err) => {
        if (request === objectListRequest.current) setError(err);
      });
  }, []);

  // Load the object list on start; keep the saved selection when it still exists.
  useEffect(() => {
    const request = objectListRequest;
    void refreshObjects();
    return () => {
      request.current++;
    };
  }, [refreshObjects]);

  // Only the latest request for this selection may publish data or errors.
  useEffect(() => {
    if (activeObjectId == null) return undefined;
    saveSelectedObject(activeObjectId);
    let active = true;
    let latest = 0;
    async function refresh() {
      const request = ++latest;
      try {
        const data = await loadObjectData(activeObjectId);
        if (active && request === latest) {
          setLoaded({ id: activeObjectId, data });
          setError(null);
        }
      } catch (err) {
        if (active && request === latest) setError(err);
      }
    }
    objectLoader.current = { id: activeObjectId, refresh };
    refresh();
    return () => {
      active = false;
      objectLoader.current = null;
    };
  }, [activeObjectId]);

  function refreshObject() {
    const loader = objectLoader.current;
    if (loader?.id === activeObjectId) return loader.refresh();
  }

  function refreshReadings(changedMeterId = meter?.id) {
    // CSV files may include readings from several meters in this property.
    if (data?.meters.some((item) => item.kind === 'water' && (changedMeterId == null || item.id === changedMeterId))) {
      refreshWaterReview();
    }
    return refreshObject();
  }

  async function changePrefs(next, spacing) {
    await queuePrefs(async () => {
      if (user && prefs !== next) await savePreferences(next);
      saveDensity(spacing);
      setDensity(spacing);
      savePrefs(next);
      setPrefs(next);
    });
  }

  async function signOut() {
    try {
      await logout();
      window.location.assign('/');
    } catch (err) {
      setError(err);
    }
  }

  const actions = {
    // Several meters at one moment go in one request, so either all or none are saved.
    saveMeters: async (payloads) => {
      try {
        await createReadings(payloads);
      } finally {
        await refreshReadings();
      }
    },
    correctReading: async (id, values) => {
      await correctReading(id, values);
      await refreshReadings();
    },
    saveRefill: async (meterId, body) => {
      await createRefill(meterId, body);
      await refreshObject();
    },
    saveTankLevel: async (meterId, body) => {
      await createTankLevel(meterId, body);
      await refreshObject();
    },
    saveTankSize: async (meterId, size) => {
      await updateMeter(meterId, { tank_size: size });
      await refreshObject();
    },
    remove: async (endpoint, id) => {
      if (!(await confirm(t('app.deleteEntry')))) return;
      try {
        await DELETE_ENDPOINTS[endpoint](id);
        if (endpoint === 'readings') await refreshReadings();
        else await refreshObject();
      } catch (err) {
        setError(err);
      }
    },
  };

  async function saveObject(payload, id) {
    if (id == null) {
      const created = await createObject(payload);
      await refreshObjects(created.id);
    } else {
      await updateObject(id, payload);
      refreshWaterReview();
      if (payload.time_zone) await refreshObject();
      await refreshObjects();
    }
  }

  function restoredBackup() {
    window.location.reload();
  }

  async function removeObject(id) {
    await deleteObject(id);
    refreshWaterReview();
    await refreshObjects();
  }

  async function addMeter(payload) {
    const created = await createMeter(objectId, payload);
    await refreshObject();
    return created;
  }

  async function updateMeterInfo(id, body) {
    await updateMeter(id, body);
    await refreshReadings(id);
  }

  async function saveTariff(id, field, tariff, ocrRevision) {
    const updated = await (field === 'gasTariff' ? updateGasTariff : updateUtilityTariff)(id, tariff, ocrRevision);
    await refreshObject();
    return updated;
  }

  async function removeMeter(id) {
    await deleteMeter(id);
    await refreshReadings(id);
  }

  const roomOpen = page === 'overview' && detail && meter?.id === meterId;
  const darkRoom = roomOpen && (meter.kind === 'power' || !KWH_KINDS.includes(meter.kind));
  const mains = data?.meters.filter((item) => item.sub_of == null) ?? [];
  const hasEnergy = mains.some(({ kind }) => kind !== 'power' && KWH_KINDS.includes(kind));
  const energyScope = hasEnergy && !roomOpen && page === 'overview'
    ? ['electricity', 'heat'].includes(flowView) && balanceMeters(mains, flowView).length
      ? flowView : meterId == null || ['energy', 'electricity', 'heat'].includes(flowView) ? 'energy' : null
    : null;
  const selectMeter = (id) => navigate(page, id, roomOpen);
  const meterSelector = data?.meters.length > 1 && (
    <label className="shell-meter-select">
      <span className="visually-hidden">{t('nav.meter')}</span>
      <select value={meter?.id ?? ''} onChange={(event) => selectMeter(Number(event.target.value))}>
        {data.meters.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
    </label>
  );

  return (
    <I18nContext.Provider value={t}>
      <ConfirmProvider t={t}>
        <a className="skip-link" href="#main-content">{t('nav.skip')}</a>
        <div className={darkRoom ? 'app-shell in-room' : 'app-shell'} lang={prefs.lang}
          data-density={density} data-medium={energyScope || meter?.kind}>
          <header className="masthead">
            <div className="masthead-inner">
              <a className="brand" href="/" onClick={(event) => followLink(event, 'overview')}>
                <img src="/icons/droplet.svg" width="24" height="24" alt="" />
                <span>{t('app.title')}</span>
              </a>
              {objects?.length > 0 && (
                <label className="object-picker">
                  <Icon name="House" size={17} />
                  <span className="visually-hidden">{t('object.label')}</span>
                  <select value={objectId ?? ''} onChange={(event) => {
                    setObjectId(Number(event.target.value));
                    navigate(page, null);
                  }}>
                    {objects.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                  </select>
                  <Icon name="ChevronDown" size={14} />
                </label>
              )}
              <nav className="app-nav" aria-label={t('nav.title')}>
                {NAVIGATION.filter(({ page: target }) =>
                  (target !== 'settings-documents' || (canManage && mains.length))).map((item) => (
                  <a key={item.page} href={PATHS[item.page]} title={t(item.label)}
                    aria-current={activePage === item.page ? 'page' : undefined}
                    aria-haspopup={sectionFor(item.page) ? 'dialog' : undefined}
                    onClick={(event) => followLink(event, item.page)}>
                    <Icon name={item.icon} size={18} />
                    <span className={item.page === 'settings' ? 'visually-hidden' : 'nav-text'}>{t(item.label)}</span>
                  </a>
                ))}
              </nav>
              {user && <button className="account-avatar" aria-haspopup="dialog" type="button"
                title={user.name || user.email} aria-label={t('settingsPage.account')}
                onClick={() => navigate('settings-account')}>{initials(user)}</button>}
            </div>
          </header>

          <main className="app-main" id="main-content" ref={content} tabIndex={-1}>
            {error && <div className="banner error" role="alert">{errorText(error, t)}</div>}
            {stale && <div className="banner error" role="alert">
              {t('err.data.stale')}{' '}
              <button type="button" onClick={() => window.location.reload()}>{t('data.reload')}</button>
            </div>}
            {canBackup && !waterDismissed && !stale && settingsSection !== 'water' && waterReview?.issues.length > 0 &&
              <aside className="banner water-migration-offer" aria-label={t('waterMigration.title')}>
                <div>
                  <strong>{t('waterMigration.title')}</strong>
                  <p>{t('waterMigration.offer')}</p>
                </div>
                <div className="water-migration-actions">
                  <button type="button" className="primary" onClick={() => navigate('settings-water')}>{t('water.reviewOpen')}</button>
                  <button type="button" className="ghost" onClick={() => setWaterDismissed(true)}>{t('waterMigration.later')}</button>
                </div>
              </aside>}
            {meter ? (
              <MeterView
                meter={meter}
                meters={data.meters}
                onSelectMeter={selectMeter}
                flowView={energyScope}
                onFlow={(view, id) => navigate('overview', id, false, 'reading', view)}
                detail={roomOpen}
                onDetail={(id) => {
                  if (!id && history.state?.returnToBalance) history.back();
                  else navigate('overview', id || meter.id, Boolean(id));
                }}
                onAddEntry={(tab) => navigate('meters', meter.id, false, tab)}
                entryTab={entryTab}
                onSelectEntry={setEntryTab}
                readings={data.readings}
                refills={data.refills}
                tankLevels={data.levels}
                range={range}
                ranges={RANGES}
                onRange={(next) => {
                  setRange(next);
                  const url = new URL(location.href);
                  setPeriod(url, next);
                  history.replaceState(history.state, '', url);
                }}
                actions={actions}
                page={page}
                onPage={navigate}
                objectName={object.name}
                timeZone={object.time_zone}
                currency={prefs.currency}
                canRecord={canRecord}
                canManage={canManage}
                meterSelector={meterSelector}
              />
            ) : (
              <section className="shell-empty">
                <h1>{t(NAVIGATION.find((item) => item.page === page).label)}</h1>
                {!error && (!objects || (object && !data)) ? (
                  <p className="muted" role="status">{t('app.loading')}</p>
                ) : objects && (!object || data) && (
                  <div className="card setup-guide">
                    <img src="/icons/gauge.svg" width="46" height="46" alt="" />
                    <h2>{t(object ? 'app.noMeter' : 'app.noObject', { name: object?.name })}</h2>
                    <p className="muted">{canStart
                      ? t(object ? 'app.addMeterHint' : 'app.addPropertyHint')
                      : t(object ? 'app.askForMeter' : 'app.askForAccess')}</p>
                    {canStart && <div className="inline">
                      <a className="primary" href={PATHS[object ? 'settings-meters' : 'settings-objects']}
                        onClick={(event) => followLink(event, object ? 'settings-meters' : 'settings-objects')}>
                        {t(object ? 'meter.create' : 'object.create')}
                      </a>
                      {!object && canBackup && <a href={PATHS['settings-backup']} onClick={(event) => followLink(event, 'settings-backup')}>
                        {t('backup.restore')}
                      </a>}
                    </div>}
                  </div>
                )}
              </section>
            )}
          </main>
          <footer className="app-footer">
            <a href={REPO_URL} target="_blank" rel="noopener noreferrer">{t('app.title')} {t('footer.version')} {__APP_VERSION__}</a>
          </footer>
        </div>
        {settingsSection && <Suspense fallback={<p role="status">{t('app.loading')}</p>}>
          <SettingsPage
            section={settingsSection}
            onSection={(section, id) => navigate(SETTINGS_PAGES[section], id)}
            onDocumentApplied={refreshObject}
            documentMeterId={settingsMeter ?? meter?.sub_of ?? meter?.id}
            prefs={prefs}
            density={density}
            onClose={closeSettings}
            onSelectObject={(id) => {
              setObjectId(id);
              setMeterId(null);
              setDetail(false);
              navigate('settings-objects', null);
            }}
            readings={data?.readings}
            user={user}
            auth={auth}
            onSignOut={signOut}
            error={error}
            canManage={canManage}
            canRecord={canRecord}
            onImported={() => refreshReadings(null)}
            canCreateObject={canCreateObject}
            canBackup={canBackup}
            waterReview={waterReview}
            waterError={waterError}
            waterReceipt={waterReceipt}
            waterStale={stale}
            onRefreshWater={refreshWaterReview}
            onWaterHistory={showWaterHistory}
            canAdminister={Boolean(user?.admin)}
            signedIn={Boolean(user)}
            objects={objects}
            startWithMeterForm={Boolean(object && !data?.meters.length)}
            onFirstMeterAdded={(newMeter) => {
              navigate('meters', newMeter.id);
            }}
            onSavePrefs={changePrefs}
            object={object}
            loadingObjects={!objects && !error}
            meters={data?.meters ?? null}
            onSaveObject={saveObject}
            onDeleteObject={removeObject}
            onAddMeter={addMeter}
            onUpdateMeter={updateMeterInfo}
            onSaveTariff={saveTariff}
            preferredMeterId={settingsMeter}
            dataStale={stale}
            onDeleteMeter={removeMeter}
            onRestored={restoredBackup}
          />
        </Suspense>}
      </ConfirmProvider>
    </I18nContext.Provider>
  );
}
