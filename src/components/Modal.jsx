import { useEffect, useRef } from 'react';

export default function Modal({ title, onClose, children }) {
  const dialog = useRef(null);
  const content = useRef(null);

  useEffect(() => {
    const element = dialog.current;
    const opener = document.activeElement;
    element.showModal();
    content.current.focus();
    return () => {
      element.close();
      opener?.focus?.();
    };
  }, []);

  return (
    <dialog
      ref={dialog}
      className="modal-backdrop"
      aria-label={title}
      onCancel={(e) => { e.preventDefault(); onClose(); }}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div ref={content} className="modal" tabIndex={-1}>
        {children}
      </div>
    </dialog>
  );
}
