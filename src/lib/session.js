import { endSession, fetchObjects, fetchSession, renewAccess } from '../api.js';

// The session can expire while the browser is asleep, or a grant can change
// without a request from the current view. Recheck both before revealing it.
export function observeSession({ ready, ended, checking, failed }) {
  let current;
  let auth;
  let pending;
  let expiry;
  let stopped = false;

  function finish() {
    if (stopped) return;
    stop();
    ended(auth);
  }

  function scheduleExpiry(deadline) {
    clearTimeout(expiry);
    if (!deadline) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return endSession();
    // Session lifetimes can exceed the browser's signed 32 bit timer range.
    expiry = setTimeout(() => scheduleExpiry(deadline), Math.min(remaining, 2147483647));
  }

  async function check(lock = false) {
    if (stopped || (pending && !lock)) return;
    if (lock) checking();
    pending?.abort();
    const controller = new AbortController();
    pending = controller;
    try {
      const session = await fetchSession(controller.signal);
      if (controller.signal.aborted) return;
      auth = session.auth;
      if (auth.enabled && !session.user) return endSession();
      if (current && (session.user?.email !== current.user?.email ||
          session.auth.provider !== current.auth.provider || session.auth.enabled !== current.auth.enabled)) {
        return endSession();
      }
      scheduleExpiry(session.expiresAt);
      if (stopped) return;
      const scoped = session.auth.accessMode === 'scoped' && !session.user?.admin;
      const objects = scoped ? await fetchObjects(controller.signal) : null;
      if (controller.signal.aborted) return;
      const access = JSON.stringify([session.auth.accessMode, session.user?.admin, objects?.map(({ id, role }) => [id, role])]);
      if (current && current.access !== access) renewAccess();
      current = { ...session, access };
      ready(current);
      if (!session.auth.enabled) clearInterval(poll);
    } catch (error) {
      if (!controller.signal.aborted) failed(error);
    } finally {
      if (pending === controller) pending = null;
    }
  }

  function activate() {
    if (current && !current.auth.enabled) return;
    if (document.visibilityState !== 'hidden') void check(true);
    else if (current) checking();
  }
  function restored(event) {
    if (event.persisted) activate();
  }
  const poll = setInterval(() => {
    if (document.visibilityState !== 'hidden') void check();
  }, 60000);
  window.addEventListener('usage-session-ended', finish);
  window.addEventListener('usage-access-changed', activate);
  window.addEventListener('pageshow', restored);
  window.addEventListener('focus', activate);
  document.addEventListener('visibilitychange', activate);
  void check();

  function stop() {
    stopped = true;
    pending?.abort();
    clearTimeout(expiry);
    clearInterval(poll);
    window.removeEventListener('usage-session-ended', finish);
    window.removeEventListener('usage-access-changed', activate);
    window.removeEventListener('pageshow', restored);
    window.removeEventListener('focus', activate);
    document.removeEventListener('visibilitychange', activate);
  }
  return stop;
}
