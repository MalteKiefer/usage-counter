const FAILURES = { failed: 'login.failed', denied: 'login.denied' };

// The server sends a bounded failure identifier back to the app. Only listed values map to a message.
export function loginFailureKey(search) {
  const value = new URLSearchParams(search).get('login');
  return value !== null && Object.hasOwn(FAILURES, value) ? FAILURES[value] : null;
}

export function loginFailureReference(search) {
  const value = new URLSearchParams(search).get('ref');
  return value !== null && /^[a-f0-9]{16}$/.test(value) ? value : null;
}
