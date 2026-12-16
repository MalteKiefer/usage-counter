import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loginFailureKey, loginFailureReference } from './login.js';
import { fetchMeters, fetchReadings, renewAccess } from '../api.js';
import { observeSession } from './session.js';

test('known failures map to their message keys', () => {
  assert.equal(loginFailureKey('?login=failed'), 'login.failed');
  assert.equal(loginFailureKey('?login=denied'), 'login.denied');
});

test('missing or inherited names map to nothing', () => {
  assert.equal(loginFailureKey(''), null);
  assert.equal(loginFailureKey('?other=1'), null);
  assert.equal(loginFailureKey('?login=constructor'), null);
  assert.equal(loginFailureKey('?login=__proto__'), null);
});

test('login reference is limited to the generated hexadecimal format', () => {
  assert.equal(loginFailureReference('?ref=abc01234def05678'), 'abc01234def05678');
  assert.equal(loginFailureReference('?ref=%3Cimg%3E'), null);
  assert.equal(loginFailureReference('?ref=abc01234def056789'), null);
});

const session = {
  auth: { enabled: true, provider: 'google-workspace', accessMode: 'scoped' },
  user: { email: 'member@example.test', admin: false },
};

function browser(t, respond) {
  renewAccess();
  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  t.mock.method(globalThis, 'fetch', respond);
  const updates = [];
  const stop = observeSession({
    ready: (value) => updates.push({ state: 'ready', ...value }),
    checking: () => updates.push({ state: 'checking' }),
    ended: (auth) => updates.push({ state: 'ended', auth }),
    failed: (error) => updates.push({ state: 'failed', error }),
  });
  t.after(() => {
    stop();
    delete globalThis.window;
    delete globalThis.document;
  });
  return updates;
}

const settled = () => new Promise((resolve) => setImmediate(resolve));

test('a 401 retires the session, cancels private requests and rejects late responses', async (t) => {
  const slow = Promise.withResolvers();
  let pending;
  const updates = browser(t, async (url, { signal }) => {
    if (url === '/api/session') return Response.json(session);
    if (url === '/api/objects') return Response.json([{ id: 1, role: 'viewer' }]);
    if (url.endsWith('/readings')) {
      pending = signal;
      return slow.promise;
    }
    return new Response(null, { status: 401 });
  });
  await settled();
  const readings = fetchReadings(1);
  await assert.rejects(fetchMeters(1), /auth.required/);
  assert.equal(pending.aborted, true);
  slow.resolve(Response.json([{ id: 9 }]));
  await assert.rejects(readings, { name: 'AbortError' });
  await assert.rejects(fetchReadings(1), { name: 'AbortError' });
  window.dispatchEvent(new Event('focus'));
  await settled();
  assert.deepEqual(updates.map(({ state }) => state), ['ready', 'ended']);
  assert.deepEqual(updates.at(-1).auth, session.auth);
});

test('a scoped denial renews permissions for remaining properties and retires older loads', async (t) => {
  let objects = [{ id: 1, role: 'manager' }, { id: 2, role: 'recorder' }];
  const slow = Promise.withResolvers();
  const updates = browser(t, async (url) => {
    if (url === '/api/session') return Response.json(session);
    if (url === '/api/objects') return Response.json(objects);
    if (url.endsWith('/readings')) return slow.promise;
    if (url === '/api/objects/2/meters') return Response.json([{ id: 5 }]);
    return Response.json({ error: 'not_found' }, { status: 404 });
  });
  await settled();
  const old = fetchReadings(1);
  objects = [{ id: 2, role: 'viewer' }];
  await assert.rejects(fetchMeters(1), /not_found/);
  await settled();
  assert.deepEqual(updates.map(({ state }) => state), ['ready', 'checking', 'ready']);
  assert.notEqual(updates[0].access, updates.at(-1).access);
  slow.resolve(Response.json([{ id: 9 }]));
  await assert.rejects(old, { name: 'AbortError' });
  assert.deepEqual(await fetchMeters(2), [{ id: 5 }]);
});

test('a sleeping tab rechecks on activation, distinguishes network trouble and detects logout on back navigation', async (t) => {
  let response = () => Response.json(session);
  const updates = browser(t, async (url) => url === '/api/session' ? response() : Response.json([]));
  await settled();
  document.visibilityState = 'hidden';
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(updates.at(-1).state, 'checking');
  document.visibilityState = 'visible';
  response = () => { throw new Error('offline'); };
  document.dispatchEvent(new Event('visibilitychange'));
  await settled();
  assert.equal(updates.at(-1).state, 'failed');
  response = () => Response.json(session);
  window.dispatchEvent(new Event('focus'));
  await settled();
  assert.equal(updates.at(-1).state, 'ready');
  response = () => Response.json({ ...session, user: null });
  window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
  await settled();
  assert.equal(updates.at(-1).state, 'ended');
});

test('the server expiry deadline applies even with a different browser clock', async (t) => {
  const headers = { Date: 'Tue, 01 Jan 2030 00:01:00 GMT', 'X-Session-Expires-At': String(Date.parse('2030-01-01T00:00:00Z')) };
  const updates = browser(t, async () => Response.json(session, { headers }));
  await settled();
  assert.deepEqual(updates.map(({ state }) => state), ['ended']);
});
