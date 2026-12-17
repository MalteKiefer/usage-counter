import { useEffect, useId, useRef, useState } from 'react';
import { deleteContractDocument, errorText, fetchContractDocument, fetchContractStatus, uploadContractDocument } from '../api.js';
import { useT } from '../i18n.js';
import { fmtDateTime } from '../lib/format.js';
import { confirm } from './ConfirmDialog.jsx';
import Icon from './Icon.jsx';
import ContractOcr from './ContractOcr.jsx';

export default function ContractDocument({ meterId, stale, disabled, ocrFields, onUseOcr, onDocumentChanged }) {
  const t = useT();
  const headingId = useId();
  const fileInput = useRef(null);
  const [status, setStatus] = useState();
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    let active = true;
    fetchContractStatus(meterId).then(({ document }) => {
      if (active) setStatus(document);
    }).catch((failure) => {
      if (active) setError(failure);
    });
    return () => { active = false; };
  }, [meterId]);

  const locked = busy || disabled || stale;

  function changeDocument(document) {
    setStatus(document);
    setRevision((previous) => previous + 1);
    onDocumentChanged?.();
  }

  async function run(action) {
    if (locked) return;
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  }

  async function upload(event) {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file || locked) return;
    if (status && !await confirm(t('contracts.replaceQuestion'), {
      title: t('contracts.title'), confirmLabel: t('contracts.replace'), destructive: true,
    })) return;
    await run(async () => changeDocument((await uploadContractDocument(meterId, file)).document));
  }

  async function download() {
    await run(async () => {
      const url = URL.createObjectURL(await fetchContractDocument(meterId));
      const link = document.createElement('a');
      link.href = url;
      link.download = 'contract.pdf';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
  }

  async function remove() {
    if (locked || !await confirm(t('contracts.removeQuestion'), {
      title: t('contracts.title'), confirmLabel: t('contracts.remove'), destructive: true,
    })) return;
    await run(async () => {
      await deleteContractDocument(meterId);
      changeDocument(null);
    });
  }

  return (
    <section className="settings-contract" aria-labelledby={headingId} aria-busy={busy}>
      <h3 id={headingId}>{t('contracts.title')}</h3>
      <div className="settings-row contract-file">
        <span className="settings-tile"><Icon name="FileText" /></span>
        <span role="status">{status ? t('contracts.stored', {
          date: fmtDateTime(status.uploadedAt.slice(0, 16) + 'Z', Intl.DateTimeFormat().resolvedOptions().timeZone),
        }) : !error && t(status === undefined ? 'app.loading' : 'contracts.empty')}</span>
        <input ref={fileInput} hidden aria-label={t(status ? 'contracts.replace' : 'contracts.upload')}
          type="file" accept="application/pdf,.pdf" onChange={upload} disabled={locked || status === undefined} />
        <button type="button" className="ghost" onClick={() => fileInput.current.click()} disabled={locked || status === undefined}>
          {t(status ? 'contracts.replace' : 'contracts.upload')}
        </button>
      </div>
      <p className="muted">{t('contracts.hint')}</p>
      {status && <div className="settings-actions">
        <button type="button" className="ghost" onClick={download} disabled={locked}>{t('contracts.download')}</button>
        <button type="button" className="ghost danger-text" onClick={remove} disabled={locked}>{t('contracts.remove')}</button>
      </div>}
      {error && <p className="banner error" role="alert">{errorText(error, t)}</p>}
      {status && ocrFields && <ContractOcr key={revision} meterId={meterId} fields={ocrFields}
        stale={stale} disabled={locked} onUse={onUseOcr} />}
    </section>
  );
}
