import { useCallback, useEffect, useId, useRef, useState } from 'react';

// Replaces window.confirm with the app's own dialog. The provider registers the request function, so any
// component can call confirm(message) without a hook. It resolves to true or false.
let request = null;
export const confirm = (message, options) => (request ? request(message, options) : Promise.resolve(false));

export function ConfirmProvider({ t, children }) {
  const [pending, setPending] = useState(null);
  const resolveOpen = useRef(null);
  const returnFocus = useRef(null);
  const dialog = useRef(null);
  const cancelButton = useRef(null);
  const titleId = useId();
  const questionId = useId();

  // Closes the open question with a result and gives focus back to the control that asked.
  const answer = useCallback((result) => {
    const resolve = resolveOpen.current;
    resolveOpen.current = null;
    dialog.current?.close();
    setPending(null);
    resolve?.(result);
    returnFocus.current?.focus?.();
    returnFocus.current = null;
  }, []);

  useEffect(() => {
    // Asking again answers the open question with false, so no caller waits forever.
    request = (message, options) =>
      new Promise((resolve) => {
        const wasOpen = resolveOpen.current !== null;
        resolveOpen.current?.(false);
        resolveOpen.current = resolve;
        // Only the first question remembers where focus came from; the dialog's own buttons must not.
        if (!wasOpen) returnFocus.current = document.activeElement;
        setPending({ ...options, message });
      });
    return () => {
      // Unmounting closes an open question, so its caller is not left waiting.
      resolveOpen.current?.(false);
      resolveOpen.current = null;
      request = null;
    };
  }, []);

  useEffect(() => {
    if (!pending) return;
    if (!dialog.current.open) dialog.current.showModal();
    cancelButton.current.focus();
  }, [pending]);

  return (
    <>
      {children}
      {pending && (
        <dialog
          ref={dialog}
          className="modal-backdrop"
          role="alertdialog"
          aria-labelledby={titleId}
          aria-describedby={questionId}
          onCancel={(e) => { e.preventDefault(); answer(false); }}
          onMouseDown={(e) => e.target === e.currentTarget && answer(false)}
        >
          <div className="modal confirm-modal">
            <h2 id={titleId}>{pending.title ?? t('confirm.title')}</h2>
            <p id={questionId}>{pending.message}</p>
            <div className="modal-actions">
              <button type="button" ref={cancelButton} className="ghost" onClick={() => answer(false)}>
                {pending.cancelLabel ?? t('common.cancel')}
              </button>
              <button type="button" className={pending.destructive ? 'primary danger-primary' : 'primary'} onClick={() => answer(true)}>
                {pending.confirmLabel ?? t('common.confirm')}
              </button>
            </div>
          </div>
        </dialog>
      )}
    </>
  );
}
