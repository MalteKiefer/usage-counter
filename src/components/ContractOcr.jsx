import { useEffect, useState } from 'react';
import { errorText, fetchContractOcr, fetchDocumentOcr, startContractOcr, startDocumentOcr } from '../api.js';
import { useT } from '../i18n.js';
import { fmtWallDate, formatDecimalInput } from '../lib/format.js';

const POLL_DELAY_MS = 2500;

function candidateValue(name, value) {
  if (['provider', 'currency'].includes(name)) return typeof value === 'string' ? value : null;
  if (!['validFrom', 'invoiceDate', 'deliveryDate'].includes(name)) return Number.isFinite(value) ? formatDecimalInput(value) : null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const day = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(day) && new Date(day).toISOString().slice(0, 10) === value ? fmtWallDate(day) : null;
}

function OcrSuggestions({ result, fields, disabled, onUse }) {
  const t = useT();
  const [selected, setSelected] = useState([]);
  const candidates = fields.flatMap(({ name, label, reference }) => {
    const candidate = result.suggestions?.[name];
    const value = candidateValue(name, candidate?.value);
    if (value === null || typeof candidate?.excerpt !== 'string') return [];
    const currency = ['total', 'unitPrice'].includes(name) ? result.suggestions?.currency?.value : null;
    return [{ name, label, value, candidate, reference, currency }];
  });

  function useSelection() {
    const values = Object.fromEntries(candidates
      .filter(({ name }) => selected.includes(name))
      .map(({ name, candidate }) => [name, candidate.value]));
    if ('total' in values && result.suggestions.currency) values.currency = result.suggestions.currency.value;
    onUse(values, result.revision);
    setSelected([]);
  }

  if (!candidates.length || !result.revision) {
    return <p className="muted" role="status">{t('ocr.noSuggestions')}</p>;
  }
  return (
    <fieldset className="contract-ocr-suggestions" disabled={disabled}>
      <legend>{t('ocr.suggestions')}</legend>
      <p className="muted">{t('ocr.review')}</p>
      {candidates.map(({ name, label, value, candidate, reference, currency }) => reference ? (
        <p key={name}>{label} · <strong>{value} {currency}</strong> <small>{candidate.excerpt}</small></p>
      ) : (
        <label className="contract-ocr-choice" key={name}>
          <input type="checkbox" checked={selected.includes(name)} onChange={(event) => {
            const checked = event.target.checked;
            setSelected((previous) => checked ? [...previous, name] : previous.filter((field) => field !== name));
          }} />
          <span>
            <strong>{label} · {value} {currency}</strong>
            <small className="muted">{candidate.excerpt}</small>
          </span>
        </label>
      ))}
      <button type="button" className="ghost" disabled={!selected.length} onClick={useSelection}>
        {t('ocr.use')}
      </button>
    </fieldset>
  );
}

export default function ContractOcr({ meterId, documentId, fields, stale, disabled, onUse }) {
  const t = useT();
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  const [starting, setStarting] = useState(false);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    if (stale) return undefined;
    const controller = new AbortController();
    let timer;
    async function checkStatus() {
      try {
        const status = await (documentId ? fetchDocumentOcr(documentId, controller.signal) : fetchContractOcr(meterId, controller.signal));
        if (controller.signal.aborted) return;
        setResult(status);
        setError(null);
        if (status.state === 'pending') timer = setTimeout(checkStatus, POLL_DELAY_MS);
      } catch (failure) {
        if (!controller.signal.aborted) setError(failure);
      }
    }
    checkStatus();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [meterId, documentId, refresh, stale]);

  async function start() {
    if (starting || disabled || stale) return;
    setStarting(true);
    setError(null);
    try {
      const status = await (documentId ? startDocumentOcr(documentId) : startContractOcr(meterId));
      setResult(status);
      if (status.state === 'pending') setRefresh((previous) => previous + 1);
    } catch (failure) {
      setError(failure);
    } finally {
      setStarting(false);
    }
  }

  const state = result?.state;
  const locked = starting || disabled || stale;
  return (
    <div className="contract-ocr">
      {!state && !error && !stale && <p className="muted" role="status">{t('app.loading')}</p>}
      {starting || state === 'pending' ? <p className="muted" role="status">{t('ocr.pending')}</p> : null}
      {!starting && state === 'disabled' && <p className="muted">{t('ocr.disabled')}</p>}
      {!starting && state === 'failed' && <p className="muted" role="status">{t('ocr.failed')}</p>}
      {(state === 'idle' || state === 'failed') && (
        <button type="button" className="ghost" disabled={locked} onClick={start}>
          {t(state === 'failed' ? 'ocr.retry' : 'ocr.start')}
        </button>
      )}
      {state === 'ready' && <>
        {result.truncated && <p className="muted">{t('ocr.pageLimit')}</p>}
        <OcrSuggestions key={result.revision} result={result} fields={fields} disabled={locked} onUse={onUse} />
      </>}
      {error && <>
        <p className="banner error" role="alert">{errorText(error, t)}</p>
        {(!state || state === 'pending') && (
          <button type="button" className="ghost" onClick={() => setRefresh((previous) => previous + 1)} disabled={locked}>
            {t('ocr.refresh')}
          </button>
        )}
      </>}
    </div>
  );
}
