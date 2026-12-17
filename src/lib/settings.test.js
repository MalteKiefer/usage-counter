import assert from 'node:assert/strict';
import { test } from 'node:test';
import { translator } from '../i18n.js';
import { loadDensity, saveDensity } from './prefs.js';
import { filterSettings, initials, SETTINGS, settingsGroups } from './settings.js';

const admin = settingsGroups({ canManage: true, canBackup: true, canAdminister: true, signedIn: true });
const de = translator('de');

test('search and navigation only expose the current role’s settings', () => {
  const anonymous = settingsGroups({ canManage: true, canBackup: true });
  const reader = settingsGroups({ signedIn: true });
  assert.deepEqual(filterSettings(admin, '', de), Object.keys(SETTINGS));
  assert.deepEqual(filterSettings(anonymous, 'Backup', de), ['backup']);
  assert.deepEqual(filterSettings(anonymous, 'SSO', de), []);
  assert.deepEqual(filterSettings(anonymous, 'Profil', de), []);
  assert.deepEqual(filterSettings(reader, '', de), ['appearance', 'objects', 'meters', 'api', 'account']);
  assert.deepEqual(filterSettings(reader, 'Vertrag', de), []);
  assert.deepEqual(filterSettings(reader, 'Rechnung', de), []);
  assert.deepEqual(filterSettings(anonymous, 'Rechnung', de), ['documents']);
  assert.deepEqual(filterSettings(anonymous, 'WebDAV', de), []);
  for (const term of ['WebDAV', 'Backblaze', 'B2', 'SFTP', 'S3', 'Dropbox']) {
    assert.deepEqual(filterSettings(admin, term, de), ['storage']);
  }
  assert.deepEqual(filterSettings(admin, 'Aufträge', de), ['jobs']);
});

test('settings search matches several localized terms, including unaccented names', () => {
  assert.deepEqual(filterSettings(admin, '  ZAHLER  garten ', de), ['meters']);
  assert.deepEqual(filterSettings(admin, 'Gartenzaehler', de), ['meters']);
  assert.deepEqual(filterSettings(admin, 'Verwaltung SAML', de), ['access']);
  assert.deepEqual(filterSettings(admin, 'buckets', translator('en')), ['storage']);
  for (const term of ['Waermepumpe', 'Solarthermie', 'Photovoltaik']) {
    assert.deepEqual(filterSettings(admin, term, de), ['meters', 'energy']);
  }
  assert.deepEqual(filterSettings(settingsGroups({ signedIn: true }), 'solar thermal', translator('en')), ['meters']);
  for (const section of Object.keys(SETTINGS)) {
    for (const lang of ['de', 'en']) {
      const t = translator(lang);
      assert.ok(filterSettings(admin, t('settingsPage.' + section), t).includes(section));
    }
  }
});

test('avatars use the first and last names or the email initial', () => {
  assert.equal(initials({ name: '  Ada Maria Lovelace  ' }), 'AL');
  assert.equal(initials({ email: 'alex@example.org' }), 'A');
  assert.equal(initials({}), '');
});

test('row spacing is local, independent of account preferences and safe without storage', (t) => {
  const store = new Map([['oil-prefs', 'untouched']]);
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
  });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key) => store.get(key),
    setItem: (key, value) => store.set(key, value),
  } });
  assert.equal(loadDensity(), 'compact');
  saveDensity('normal');
  assert.equal(loadDensity(), 'normal');
  assert.equal(store.get('oil-prefs'), 'untouched');
  store.set('usage-density', 'unexpected');
  assert.equal(loadDensity(), 'compact');
  Object.defineProperty(globalThis, 'localStorage', { get() { throw new Error('storage disabled'); } });
  assert.equal(loadDensity(), 'compact');
  assert.doesNotThrow(() => saveDensity('compact'));
});
