import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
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
  fetchSession,
  fetchTankLevels,
  logout,
  savePreferences,
  updateMeter,
  updateObject,
  errorText,
} from './api.js';
import LoginScreen from './components/LoginScreen.jsx';
import { ConfirmProvider, confirm } from './components/ConfirmDialog.jsx';
import SettingsPage from './components/SettingsPage.jsx';
import { I18nContext, translator } from './i18n.js';
import { loadPrefs, loadSelectedObject, savePrefs, saveSelectedObject } from './lib/prefs.js';
import { serial } from './lib/queue.js';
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

const DELETE_ENDPOINTS = {
  readings: deleteReading,
  refills: deleteRefill,
  'tank-levels': deleteTankLevel,
};

const NAVIGATION = [
  { page: 'overview', icon: 'home', label: 'nav.overview' },
  { page: 'meters', icon: 'gauge', label: 'nav.meters' },
  { page: 'history', icon: 'file-description', label: 'nav.history' },
  { page: 'settings', icon: 'settings', label: 'settings.title' },
];

const PATHS = {
  overview: '/',
  meters: '/meters',
  history: '/history',
  settings: '/settings',
  'settings-meters': '/settings/meters',
  'settings-backup': '/settings/backup',
};

const SETTINGS_PAGES = { appearance: 'settings', meters: 'settings-meters', backup: 'settings-backup' };

function pageFromLocation() {
  const path = window.location.pathname.replace(/\/$/, '') || '/';
  return Object.keys(PATHS).find((page) => PATHS[page] === path) ?? 'overview';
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
  const t = translator(loadPrefs().lang);

  useEffect(() => {
    fetchSession()
      .then(setSession)
      .catch((err) => setSessionError(err));
  }, []);

  if (sessionError) return <div className="banner error">{errorText(sessionError, t)}</div>;
  if (!session) return <p className="app-loading" role="status">{t('app.loading')}</p>;
  if (session.auth.enabled && !session.user) {
    return (
      <I18nContext.Provider value={t}>
        <LoginScreen provider={session.auth.provider} />
      </I18nContext.Provider>
    );
  }
  return <Main user={session.user} />;
}

function Main({ user }) {
  const [prefs, setPrefs] = useState(() => user?.prefs ?? loadPrefs());
  // Preference saves go out in order, so the last change is the one the server keeps.
  const [queuePrefs] = useState(serial);
  // Formatted labels also depend on the date and number preferences.
  const t = useMemo(() => translator(prefs.lang), [prefs]);
  setFormatPrefs(prefs);

  const [objects, setObjects] = useState(null);
  const [objectId, setObjectId] = useState(loadSelectedObject);
  const [loaded, setLoaded] = useState(null);
  const [dataVersion, setDataVersion] = useState(0);
  const [meterId, setMeterId] = useState(null);
  const [range, setRange] = useState(RANGES.at(-1));
  const [page, setPage] = useState(pageFromLocation);
  const [error, setError] = useState(null);
  const content = useRef(null);
  const focusPage = useRef(false);
  const objectLoader = useRef(null);
  const objectListRequest = useRef(0);

  const settingsSection = Object.keys(SETTINGS_PAGES).find((section) => SETTINGS_PAGES[section] === page);
  const activePage = settingsSection ? 'settings' : page;

  useEffect(() => {
    const readLocation = () => {
      focusPage.current = true;
      setPage(pageFromLocation());
    };
    window.addEventListener('popstate', readLocation);
    return () => window.removeEventListener('popstate', readLocation);
  }, []);

  useEffect(() => {
    if (focusPage.current) {
      focusPage.current = false;
      content.current?.focus();
      window.scrollTo(0, 0);
    }
  }, [page]);

  function navigate(nextPage) {
    if (nextPage === page) return;
    window.history.pushState(null, '', PATHS[nextPage]);
    focusPage.current = !settingsSection || !Object.values(SETTINGS_PAGES).includes(nextPage);
    setPage(nextPage);
  }

  function followLink(event, nextPage) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate(nextPage);
  }

  const object = objects?.find((o) => o.id === objectId) ?? null;
  const activeObjectId = object?.id ?? null;
  const data = loaded?.id === activeObjectId && loaded.version === dataVersion ? loaded.data : null;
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
          setLoaded({ id: activeObjectId, version: dataVersion, data });
          setError(null);
        }
      } catch (err) {
        if (active && request === latest) setError(err);
      }
    }
    objectLoader.current = { id: activeObjectId, version: dataVersion, refresh };
    refresh();
    return () => {
      active = false;
      objectLoader.current = null;
    };
  }, [activeObjectId, dataVersion]);

  function refreshObject() {
    const loader = objectLoader.current;
    if (loader?.id === activeObjectId && loader.version === dataVersion) return loader.refresh();
  }

  async function changePrefs(next) {
    await queuePrefs(async () => {
      if (user) await savePreferences(next);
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
        await refreshObject();
      }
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
        await refreshObject();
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
      await refreshObjects();
    }
  }

  async function restoredBackup() {
    // Restored objects can reuse the same IDs but have completely different data.
    setObjects(null);
    setLoaded(null);
    await refreshObjects();
    setDataVersion((version) => version + 1);
  }

  async function removeObject(id) {
    await deleteObject(id);
    await refreshObjects();
  }

  async function addMeter(payload) {
    await createMeter(objectId, payload);
    await refreshObject();
  }

  async function updateMeterInfo(id, body) {
    await updateMeter(id, body);
    await refreshObject();
  }

  async function removeMeter(id) {
    await deleteMeter(id);
    await refreshObject();
  }

  const meterSelector = data?.meters.length > 1 && (
    <label className="shell-meter-select">
      <span className="visually-hidden">{t('nav.meter')}</span>
      <select value={meter?.id ?? ''} onChange={(event) => setMeterId(Number(event.target.value))}>
        {data.meters.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
    </label>
  );

  return (
    <I18nContext.Provider value={t}>
      <ConfirmProvider t={t}>
        <a className="skip-link" href="#main-content">{t('nav.skip')}</a>
        <div className="app-shell" lang={prefs.lang}>
          <aside className="app-sidebar">
            <a className="brand" href={PATHS.overview} onClick={(event) => followLink(event, 'overview')}>
              <img src="/icons/droplet.svg" width="26" height="26" alt="" />
              {t('app.title')}
            </a>
            <label className="object-picker">
              <span>{t('object.label')}</span>
              <select
                value={objectId ?? ''}
                onChange={(event) => setObjectId(Number(event.target.value))}
                disabled={!objects?.length}
              >
                {!objects?.length && <option value="">{t('nav.noObject')}</option>}
                {objects?.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </label>
            <nav className="app-nav" aria-label={t('nav.title')}>
              {NAVIGATION.map((item) => (
                <a
                  key={item.page}
                  href={PATHS[item.page]}
                  aria-current={activePage === item.page ? 'page' : undefined}
                  onClick={(event) => followLink(event, item.page)}
                >
                  <img src={`/icons/${item.icon}.svg`} alt="" width="21" height="21" />
                  <span>{t(item.label)}</span>
                </a>
              ))}
            </nav>
            <div className="sidebar-footer">
              {user && (
                <div className="sidebar-account">
                  {user.picture && <img src={user.picture} alt="" width="28" height="28" />}
                  <span>{user.name}</span>
                  <button type="button" className="ghost" onClick={signOut}>{t('user.logout')}</button>
                </div>
              )}
              <a href={REPO_URL} target="_blank" rel="noopener noreferrer">{t('footer.version')} {__APP_VERSION__}</a>
            </div>
          </aside>

          <main className="app-main" id="main-content" ref={content} tabIndex={-1}>
            {error && <div className="banner error" role="alert">{errorText(error, t)}</div>}
            {settingsSection ? (
              <SettingsPage
                section={settingsSection}
                onSection={(section) => navigate(SETTINGS_PAGES[section])}
                prefs={prefs}
                onSavePrefs={changePrefs}
                object={object}
                loadingObjects={!objects && !error}
                meters={data?.meters ?? null}
                onSaveObject={saveObject}
                onDeleteObject={removeObject}
                onAddMeter={addMeter}
                onUpdateMeter={updateMeterInfo}
                onDeleteMeter={removeMeter}
                onRestored={restoredBackup}
              />
            ) : meter ? (
              <MeterView
                key={meter.id}
                meter={meter}
                meters={data.meters}
                readings={data.readings}
                refills={data.refills}
                tankLevels={data.levels}
                range={range}
                ranges={RANGES}
                onRange={setRange}
                actions={actions}
                page={page}
                onPage={navigate}
                objectName={object.name}
                meterSelector={meterSelector}
              />
            ) : (
              <section className="shell-empty">
                <h1>{t(NAVIGATION.find((item) => item.page === page).label)}</h1>
                {!error && (!objects || (object && !data)) ? (
                  <p className="muted" role="status">{t('app.loading')}</p>
                ) : objects && (!object || data) && (
                  <>
                    <p className="muted">{t(object ? 'app.noMeter' : 'app.noObject')}</p>
                    <a className="primary" href={PATHS['settings-meters']} onClick={(event) => followLink(event, 'settings-meters')}>
                      {t(object ? 'meter.manage' : 'object.new')}
                    </a>
                  </>
                )}
              </section>
            )}
          </main>
        </div>
      </ConfirmProvider>
    </I18nContext.Provider>
  );
}
