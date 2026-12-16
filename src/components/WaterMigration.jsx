import { useState } from 'react';
import { applyWaterMigration, errorText } from '../api.js';
import { useT } from '../i18n.js';
import { fmt, fmtDateTime, formatWaterInput } from '../lib/format.js';
import { MAX_WATER_CORRECTIONS, selectWaterCorrection } from '../lib/water.js';
import { confirm } from './ConfirmDialog.jsx';

const RECEIPT_KEY = 'usage-water-migration-receipt';

export function loadWaterMigrationReceipt() {
  try {
    const receipt = JSON.parse(sessionStorage.getItem(RECEIPT_KEY) ?? 'null');
    return Number.isSafeInteger(receipt?.corrected) && receipt.corrected > 0 && typeof receipt.backup === 'string'
      ? receipt : null;
  } catch {
    return null;
  }
}

export function forgetWaterMigrationReceipt() {
  try {
    sessionStorage.removeItem(RECEIPT_KEY);
  } catch {
    // The browser may have disabled storage.
  }
}

function rememberReceipt(result) {
  try {
    sessionStorage.setItem(RECEIPT_KEY, JSON.stringify({
      corrected: result.corrected,
      backup: result.backup,
    }));
  } catch {
    // The repair is still complete, even if the browser cannot remember the receipt.
  }
}

function reviewDate(value, timeZone) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z?$/.test(value) || !Number.isFinite(Date.parse(value))) return value;
  return fmtDateTime(value, timeZone);
}

export default function WaterMigration({ report, error, onRefresh, onHistory, stale, receipt }) {
  const t = useT();
  const [selected, setSelected] = useState(() => new Set());
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState(null);
  const proposals = new Map(report?.suggestedPlan.map((entry) => [entry.id, entry]));
  const plan = report?.suggestedPlan.filter((proposal) => selected.has(proposal)) ?? [];
  const full = plan.length >= MAX_WATER_CORRECTIONS;

  async function apply() {
    if (!plan.length || stale || applying) return;
    const accepted = await confirm(t('waterMigration.confirm', { count: plan.length }), {
      title: t('waterMigration.title'),
      confirmLabel: t('waterMigration.apply'),
      destructive: true,
    });
    if (!accepted) return;
    setApplying(true);
    setApplyError(null);
    try {
      rememberReceipt(await applyWaterMigration(plan));
      window.location.reload();
    } catch (err) {
      setApplyError(err);
      setApplying(false);
    }
  }

  return (
    <section className="water-migration" aria-busy={applying} aria-label={t('waterMigration.title')}>
      <h2>{t('waterMigration.title')}</h2>
      {receipt && <p className="banner" role="status">{t('waterMigration.applied', receipt)}</p>}
      <p>{t('waterMigration.instructions')}</p>
      {(error || applyError) && <p className="banner error" role="alert">{errorText(error ?? applyError, t)}</p>}
      {!report && !error && <p className="muted" role="status">{t('app.loading')}</p>}
      {report?.issues.length === 0 && <p className="muted" role="status">{t('waterMigration.none')}</p>}
      {report?.issues.length > 0 && <>
        {proposals.size > 0 && <p className="muted" role="status">
          {t('waterMigration.selection', { count: plan.length, limit: MAX_WATER_CORRECTIONS })}
        </p>}
        <ul className="water-migration-items">
          {report.issues.map((issue) => {
            const proposal = proposals.get(issue.id);
            return (
              <li key={issue.id} className="card">
                <h3>{issue.objectName} / {issue.meterName}</h3>
                <p className="muted">{reviewDate(issue.readAt, issue.timeZone)} · {t('waterMigration.stored', { value: fmt(issue.value, 20) })}</p>
                <p>{issue.reasons.map((reason) => t(`waterMigration.reason.${reason}`)).join(' · ')}</p>
                {issue.previousValue != null && <p className="muted">
                  {t('waterMigration.previous', { value: fmt(issue.previousValue, 20), date: reviewDate(issue.previousReadAt, issue.timeZone) })}
                  {issue.intervalMinutes != null && ` · ${t('water.durationMinutes', { n: fmt(issue.intervalMinutes, 1) })}`}
                </p>}
                {proposal ? (
                  <label className="water-migration-choice">
                    <input
                      type="checkbox"
                      checked={selected.has(proposal)}
                      disabled={stale || applying || (full && !selected.has(proposal))}
                      onChange={(event) => {
                        const checked = event.target.checked;
                        setSelected((items) => selectWaterCorrection(items, proposal, checked));
                      }}
                    />
                    {t('waterMigration.proposal', { value: formatWaterInput(proposal.corrected) })}
                  </label>
                ) : <p className="muted">{t('waterMigration.noProposal')}</p>}
                {issue.objectId && <button type="button" className="ghost" disabled={applying}
                  onClick={() => onHistory(issue.objectId, issue.meterId)}>
                  {t('water.reviewOpen')}
                </button>}
              </li>
            );
          })}
        </ul>
      </>}
      <div className="settings-actions">
        <button type="button" className="ghost" onClick={onRefresh} disabled={stale || applying}>
          {t('waterMigration.refresh')}
        </button>
        {proposals.size > 0 && <button type="button" className="primary" onClick={apply} disabled={!plan.length || stale || applying}>
          {applying ? t('waterMigration.applying') : t('waterMigration.applySelected', { count: plan.length })}
        </button>}
      </div>
    </section>
  );
}
