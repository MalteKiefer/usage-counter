import { useEffect, useState } from 'react';
import { errorText, fetchB2Jobs, runB2Job } from '../api.js';
import { useT } from '../i18n.js';
import { jobLocation } from '../lib/backupJobs.js';
import { fmt, fmtDateTime } from '../lib/format.js';
import { confirm } from './ConfirmDialog.jsx';
import B2Settings from './B2Settings.jsx';
import BackupRow from './BackupRow.jsx';
import Icon from './Icon.jsx';
import './B2Backups.css';

const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const errorCodes = new Set([
  'B2_CONFIG', 'B2_SECRET', 'B2_UNINITIALIZED', 'B2_LOCKED', 'B2_PASSWORD', 'B2_SNAPSHOT', 'B2_LIMIT',
  'storage.disabled', 'storage.invalid', 'storage.auth', 'storage.unavailable',
  'b2.invalid', 'b2.unavailable', 'b2.previewChanged', 'b2.failed', 'b2.busy', 'b2.secret',
]);

function localDate(value) {
  const date = new Date(value);
  if (value == null || !Number.isFinite(date.getTime())) return '—';
  return fmtDateTime(date.toISOString().slice(0, 16) + 'Z', zone);
}

export default function B2Backups({ busy, setBusy, onInspect, onStorageBack, onStorage, initialStorageId }) {
  const t = useT();
  const [status, setStatus] = useState(null);
  const [failure, setFailure] = useState(null);
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision((value) => value + 1);

  useEffect(() => {
    const controller = new AbortController();
    let timer;
    async function load() {
      try {
        const next = await fetchB2Jobs(controller.signal);
        if (controller.signal.aborted) return;
        setStatus(next);
        setFailure(null);
        if (next.available) timer = setTimeout(load, next.busy ? 5000 : 60000);
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error.code === 'auth.adminRequired') setStatus(null);
        setFailure(error);
      }
    }
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [revision]);

  return <section className="b2-backups" aria-label={t(onStorageBack ? 'storage.buckets' : 'b2.title')}>
    {onStorageBack && !status?.available &&
      <button type="button" className="ghost" onClick={onStorageBack}>{t('settingsPage.back')}</button>}
    {failure && <div className="banner error" role="alert">
      <p>{errorText(failure, t)}</p>
      <button className="ghost" type="button" onClick={refresh} disabled={busy}>{t('b2.refresh')}</button>
    </div>}
    {!status && !failure && <p role="status">{t('app.loading')}</p>}
    {(status?.available === false || failure?.code === 'auth.adminRequired') && <p className="muted">{t('b2.setup')}</p>}
    {status?.available &&
      <B2Settings status={status} onStorageBack={onStorageBack} onStorage={onStorage} initialStorageId={initialStorageId}
        disabled={busy || status.busy || Boolean(failure)}
        busy={busy} setBusy={setBusy} refresh={refresh}
        renderJob={(job, controls) => <B2Job key={JSON.stringify([job.id, job.storageId, job.enabled, job.bucket, job.prefix, job.region, job.tenant])}
          job={job} disabled={busy || status.busy || Boolean(failure)}
          setBusy={setBusy} refresh={refresh} onInspect={onInspect} controls={controls} />} />}
  </section>;
}

function B2Job({ job, disabled, setBusy, refresh, onInspect, controls }) {
  const t = useT();
  const [pending, setPending] = useState(null);
  const [message, setMessage] = useState(null);
  const [error, setError] = useState(null);
  const [snapshots, setSnapshots] = useState(null);
  const [snapshotId, setSnapshotId] = useState('');
  const [prune, setPrune] = useState(null);
  const running = pending || job.busy;
  const paused = job.enabled === false;
  const locked = paused || disabled || Boolean(running);
  const destination = jobLocation(job, t);
  const provider = t('storage.' + (job.provider || 'b2'));
  const selected = snapshots?.find((item) => item.id === snapshotId);

  async function run(action) {
    if (locked) return;
    if (action === 'init' || action === 'prune' || (action === 'backup' && job.autoPrune)) {
      const question = t(`b2.confirm.${action}`, {
        job: job.id, destination, count: fmt(prune?.ids.length, 0),
      });
      if (!(await confirm(question, {
        title: t(`b2.action.${action}`), confirmLabel: t(`b2.action.${action}`), destructive: action !== 'init',
      }))) return;
    }
    setBusy(true);
    setPending(action);
    setMessage(null);
    setError(null);
    setPrune(null);
    if (action !== 'restore') {
      setSnapshots(null);
      setSnapshotId('');
    }
    try {
      if (action === 'restore') {
        const name = `${job.id} · ${destination} · ${localDate(selected.time)} · ${snapshotId}`;
        await onInspect(name, () => runB2Job(job.id, action, { snapshotId }));
      } else {
        const body = action === 'prune' ? { previewId: prune.previewId, confirm: 'prune' } : {};
        const result = await runB2Job(job.id, action, body);
        if (action === 'list') {
          setSnapshots(result.snapshots.toSorted((a, b) => Date.parse(b.time) - Date.parse(a.time)));
        } else if (action === 'prune-preview') {
          setPrune(result);
        } else {
          setMessage(t(`b2.done.${action}`));
        }
      }
    } catch (failure) {
      setError(errorText(failure, t));
    } finally {
      setPending(null);
      setBusy(false);
      refresh();
    }
  }

  function button(action, style = 'ghost') {
    return <button type="button" className={style} onClick={() => run(action)} disabled={locked}>
      {t(`b2.action.${action}`)}
    </button>;
  }

  const schedule = job.intervalHours > 0 ? t('b2.schedule', { hours: fmt(job.intervalHours) }) : t('b2.manual');
  const targetName = job.storageId ? job.storageName : [job.tenant, job.bucketLabel || job.bucket].filter(Boolean).join(' / ');
  let status;
  if (paused) status = <span className="b2-status">{t('b2.paused')}</span>;
  else if (running) status = <span className="b2-status">{t('b2.running', { action: t('b2.action.' + running) })}</span>;
  else if (job.lastError || job.overdue) {
    status = <span className="b2-status danger-text">{t(job.overdue ? 'b2.late' : 'b2.failed')}</span>;
  } else if (job.lastSuccess != null) {
    status = <span className="b2-status b2-ok"><Icon name="Check" size={13} />{t('b2.success')}</span>;
  }
  return <details className="backup-choice" aria-busy={Boolean(running)}>
    <BackupRow icon="CalendarClock" title={job.id} description={[provider, targetName, schedule].filter(Boolean).join(' · ')}>
      {status}
    </BackupRow>
    <div className="b2-job">
      <dl className="b2-facts">
        {job.storageId ? <div><dt>{t('b2.destination')}</dt><dd>{job.storageName}</dd></div>
          : <div><dt>{t('b2.bucket')}</dt><dd>{job.bucketLabel && job.bucketLabel !== job.bucket && <>{job.bucketLabel} · </>}{job.bucket}</dd></div>}
        <div><dt>{t('b2.prefix')}</dt><dd>{job.prefix || '/'}</dd></div>
        {job.storageId ? <div><dt>{t('storage.provider')}</dt><dd>{provider}</dd></div>
          : <div><dt>{t('b2.region')}</dt><dd>{job.region || '—'}</dd></div>}
        <div><dt>{t('b2.lastSuccess')}</dt><dd>{localDate(job.lastSuccess)}</dd></div>
        <div><dt>{t('b2.nextRun')}</dt><dd>{paused ? t('b2.paused') : localDate(job.nextRun)}</dd></div>
        <div><dt>{t('b2.lastAction')}</dt><dd>{job.lastAction
          ? `${t('b2.action.' + job.lastAction)} · ${localDate(job.lastAt)}` : '—'}</dd></div>
      </dl>
      {paused && <p className="muted">{t('b2.pausedHint')}</p>}
      {!paused && job.overdue && <p className="banner error" role="alert">{t('b2.overdue')}</p>}
      {!paused && job.lastError && <p className="danger-text">
        {errorCodes.has(job.lastError)
          ? t((job.lastError.startsWith('B2_') ? 'b2.' : 'err.') + job.lastError)
          : t('b2.lastFailed')}
      </p>}
      {job.autoPrune && <p className="muted small">{t('b2.automatic')}</p>}
      <div className="inline">
        {button('backup', 'primary')}
        {button('list')}
        {controls}
      </div>
      {snapshots?.length > 0 && <p className="muted small">{t('b2.restoreHint', { zone })}</p>}
      {snapshots && (snapshots.length ? <div className="b2-snapshots">
        <label>{t('b2.snapshot')}
          <select value={snapshotId} disabled={locked} onChange={(event) => setSnapshotId(event.target.value)}>
            <option value="">{t('b2.choose')}</option>
            {snapshots.map(({ id, time }) => <option key={id} value={id}>{localDate(time)} · {id.slice(0, 12)}</option>)}
          </select>
        </label>
        <button className="ghost" type="button" disabled={locked || !selected} onClick={() => run('restore')}>
          {t('b2.action.restore')}
        </button>
        {selected && <code>{selected.id}</code>}
      </div> : <p role="status">{t('b2.empty')}</p>)}
      <details className="b2-maintenance">
        <summary>{t('b2.maintenance')}</summary>
        <p>{t('b2.retention', {
          last: fmt(job.keepLast, 0), daily: fmt(job.keepDaily, 0), weekly: fmt(job.keepWeekly, 0), monthly: fmt(job.keepMonthly, 0),
        })}</p>
        {!job.autoPrune && <p className="muted small">{t('b2.manualPrune')}</p>}
        <div className="inline">{button('prune-preview')}{button('test')}{button('check')}{button('init')}</div>
        {prune && (prune.ids.length ? <div className="b2-prune">
          <strong>{t('b2.pruneCount', { count: fmt(prune.ids.length, 0) })}</strong>
          <ul tabIndex={0}>{prune.ids.map((id) => <li key={id}><code>{id}</code></li>)}</ul>
          <div className="inline">
            {button('prune', 'primary danger-primary')}
            <button type="button" disabled={locked} className="ghost" onClick={() => setPrune(null)}>{t('common.cancel')}</button>
          </div>
        </div> : <p role="status">{t('b2.keepAll')}</p>)}
      </details>
      {running && <p role="status">{t('b2.running', { action: t('b2.action.' + running) })}</p>}
      {message && <p className="banner" role="status">{message}</p>}
      {error && <p className="banner error" role="alert">{error}</p>}
    </div>
  </details>;
}
