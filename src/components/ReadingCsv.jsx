import { useRef, useState } from 'react';
import { ApiError, errorText, exportReadingCsv, mergeReadingCsv, previewReadingCsv } from '../api.js';
import { useT } from '../i18n.js';
import { readCsvFile } from '../lib/readingsCsv.js';
import BackupRow from './BackupRow.jsx';

export default function ReadingCsv({ object, canRecord, onImported, initialOpen = false }) {
  const t = useT();
  const [preview, setPreview] = useState(null);
  const [message, setMessage] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const fileInput = useRef(null);

  async function run(action) {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await action();
    } catch (failure) {
      setError(failure instanceof ApiError ? errorText(failure, t) : t(failure.message));
    } finally {
      setBusy(false);
    }
  }

  function inspect(event) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setPreview(null);
    void run(async () => {
      const rows = await readCsvFile(file);
      setPreview({ rows, result: await previewReadingCsv(object.id, rows), filename: file.name });
    });
  }

  function save() {
    void run(async () => {
      const result = await mergeReadingCsv(object.id, preview.rows, preview.result);
      setPreview(null);
      setMessage(t('csv.done', result));
      await onImported();
    });
  }

  function download() {
    void run(async () => {
      const blob = await exportReadingCsv(object.id);
      const href = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = href;
      link.download = `usage-counter-readings-${object.id}.csv`;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(href), 1000);
    });
  }

  const content = <div className="panel backup-csv" aria-busy={busy}>
    <p>{t('csv.hint', { name: object.name })}</p>
    <p className="muted small">{t('csv.splitHint')}</p>
    <div className="inline">
      <button type="button" className="ghost" onClick={download} disabled={busy}>{t('csv.export')}</button>
      {canRecord && <>
        <button type="button" className="ghost" onClick={() => fileInput.current.click()} disabled={busy}>{t('csv.choose')}</button>
        <input ref={fileInput} type="file" accept=".csv,text/csv" onChange={inspect} hidden />
      </>}
    </div>
    {preview && <section aria-label={t('csv.preview')}>
      <h3>{preview.filename}</h3>
      <p>{t('csv.summary', preview.result)}</p>
      {preview.result.conflicts > 0 && <ul>
        {preview.result.rows.filter(({ status }) => status === 'conflict').map(({ row, error: detail }) =>
          <li key={row}>{t('csv.row', { row, error: detail ? errorText(new ApiError(detail.code, detail.params), t) : t('csv.conflict') })}</li>)}
      </ul>}
      <div className="inline">
        <button type="button" className="primary" onClick={save} disabled={busy || preview.result.conflicts > 0 || !preview.result.added}>{t('csv.merge')}</button>
        <button type="button" className="ghost" onClick={() => setPreview(null)} disabled={busy}>{t('common.cancel')}</button>
      </div>
    </section>}
    {error && <p className="banner error" role="alert">{error}</p>}
    {message && <p className="banner" role="status">{message}</p>}
  </div>;

  if (initialOpen) return content;
  return <section className="backup-other">
    <h3>{t('backup.transfer')}</h3>
    <details className="backup-choice">
      <BackupRow icon="FileSpreadsheet" title={t('csv.title')} description={object.name} />
      {content}
    </details>
  </section>;
}
