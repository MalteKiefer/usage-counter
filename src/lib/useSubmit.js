import { useRef, useState } from 'react';
import { errorText } from '../api.js';
import { useT } from '../i18n.js';

// Runs an async save, tracks busy and error state, and resets the form after success.
export function useSubmit(save, reset) {
  const t = useT();
  const [error, setError] = useState(null);
  const [failure, setFailure] = useState(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const pending = useRef(false);

  async function submit(payload) {
    if (pending.current) return;
    pending.current = true;
    clearError();
    setSaving(true);
    try {
      await save(payload);
      reset?.();
      setSaved(true);
    } catch (err) {
      setError(errorText(err, t));
      setFailure(err);
    } finally {
      pending.current = false;
      setSaving(false);
    }
  }

  function fail(message) {
    setSaved(false);
    setError(message);
    setFailure(null);
  }

  function clearError() {
    setSaved(false);
    setError(null);
    setFailure(null);
  }

  return { error, failure, saving, saved, submit, fail, clearError };
}
