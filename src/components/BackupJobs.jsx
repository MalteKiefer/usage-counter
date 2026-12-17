import { useEffect, useState } from 'react';
import { errorText, fetchBackupJobs, runBackupJob } from '../api.js';
import { useT } from '../i18n.js';
import { jobLocation } from '../lib/backupJobs.js';
import { fmt, fmtDateTime } from '../lib/format.js';
import { confirm } from './ConfirmDialog.jsx';
import StorageEntries from './StorageEntries.jsx';
import BackupRow from './BackupRow.jsx';
import Icon from './Icon.jsx';
import './Storage.css';

const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const errorCodes = new Set([
  'repository.config', 'repository.secret', 'repository.uninitialized', 'repository.locked', 'repository.password', 'repository.snapshot', 'repository.limit',
  'storage.disabled', 'storage.invalid', 'storage.auth', 'storage.unavailable',
  'storage.invalidEntry', 'storage.integrity', 'storage.previewChanged', 'storage.failed', 'storage.busy', 'storage.secret',
]);

function localDate(value) {
  const date = new Date(value);
  if (value == null || !Number.isFinite(date.getTime())) return '—';
  return fmtDateTime(date.toISOString().slice(0, 16) + 'Z', zone);
}

export default function BackupJobs({ busy, setBusy, onInspect, onStorage, initialStorageId }) {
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
        const next = await fetchBackupJobs(controller.signal);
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

  return <section className="storage-entries" aria-label={t('settingsPage.jobs')}>
    {failure && <div className="banner error" role="alert">
      <p>{errorText(failure, t)}</p>
      <button className="ghost" type="button" onClick={refresh} disabled={busy}>{t('storage.reload')}</button>
    </div>}
    {!status && !failure && <p role="status">{t('app.loading')}</p>}
    {(status?.available === false || failure?.code === 'auth.adminRequired') && <p className="muted">{t('backupJob.setup')}</p>}
    {status?.available &&
      <StorageEntries status={status} onStorage={onStorage} initialStorageId={initialStorageId}
        disabled={busy || status.busy || Boolean(failure)}
        busy={busy} setBusy={setBusy} refresh={refresh}
        renderJob={(job, controls) => <BackupJob key={JSON.stringify([job.id, job.storageId, job.enabled, job.prefix])}
          job={job} disabled={busy || status.busy || Boolean(failure)}
          setBusy={setBusy} refresh={refresh} onInspect={onInspect} controls={controls} />} />}
  </section>;
}

function BackupJob({ job, disabled, setBusy, refresh, onInspect, controls }) {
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
  const provider = t('storage.' + job.provider);
  const selected = snapshots?.find((item) => item.id === snapshotId);

  async function run(action) {
    if (locked) return;
    if (action === 'init' || action === 'prune' || (action === 'backup' && job.autoPrune)) {
      const question = t(`backupJob.confirm.${action}`, {
        job: job.id, destination, count: fmt(prune?.ids.length, 0),
      });
      if (!(await confirm(question, {
        title: t(`backupJob.action.${action}`), confirmLabel: t(`backupJob.action.${action}`), destructive: action !== 'init',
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
        await onInspect(name, () => runBackupJob(job.id, action, { snapshotId }));
      } else {
        const body = action === 'prune' ? { previewId: prune.previewId, confirm: 'prune' } : {};
        const result = await runBackupJob(job.id, action, body);
        if (action === 'list') {
          setSnapshots(result.snapshots.toSorted((a, b) => Date.parse(b.time) - Date.parse(a.time)));
        } else if (action === 'prune-preview') {
          setPrune(result);
        } else {
          setMessage(t(`backupJob.done.${action}`));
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
      {t(`backupJob.action.${action}`)}
    </button>;
  }

  const schedule = job.intervalHours > 0 ? t('backupJob.schedule', { hours: fmt(job.intervalHours) }) : t('backupJob.manual');
  let status;
  if (paused) status = <span className="storage-status">{t('backupJob.paused')}</span>;
  else if (running) status = <span className="storage-status">{t('backupJob.running', { action: t('backupJob.action.' + running) })}</span>;
  else if (job.lastError || job.overdue) {
    status = <span className="storage-status danger-text">{t(job.overdue ? 'backupJob.late' : 'backupJob.failed')}</span>;
  } else if (job.lastSuccess != null) {
    status = <span className="storage-status storage-ok"><Icon name="Check" size={13} />{t('backupJob.success')}</span>;
  }
  return <details className="backup-choice" aria-busy={Boolean(running)}>
    <BackupRow icon="CalendarClock" title={job.id} description={[provider, job.storageName, schedule].filter(Boolean).join(' · ')}>
      {status}
    </BackupRow>
    <div className="storage-job">
      <dl className="storage-facts">
        <div><dt>{t('backupJob.destination')}</dt><dd>{job.storageName}</dd></div>
        <div><dt>{t('backupJob.prefix')}</dt><dd>{job.prefix}</dd></div>
        <div><dt>{t('storage.provider')}</dt><dd>{provider}</dd></div>
        <div><dt>{t('backupJob.lastSuccess')}</dt><dd>{localDate(job.lastSuccess)}</dd></div>
        <div><dt>{t('backupJob.nextRun')}</dt><dd>{paused ? t('backupJob.paused') : localDate(job.nextRun)}</dd></div>
        <div><dt>{t('backupJob.lastAction')}</dt><dd>{job.lastAction
          ? `${t('backupJob.action.' + job.lastAction)} · ${localDate(job.lastAt)}` : '—'}</dd></div>
      </dl>
      {paused && <p className="muted">{t('backupJob.pausedHint')}</p>}
      {!paused && job.overdue && <p className="banner error" role="alert">{t('backupJob.overdue')}</p>}
      {!paused && job.lastError && <p className="danger-text">
        {errorCodes.has(job.lastError)
          ? t('err.' + job.lastError)
          : t('backupJob.lastFailed')}
      </p>}
      {job.autoPrune && <p className="muted small">{t('backupJob.automatic')}</p>}
      <div className="inline">
        {button('backup', 'primary')}
        {button('list')}
        {controls}
      </div>
      {snapshots?.length > 0 && <p className="muted small">{t('backupJob.restoreHint', { zone })}</p>}
      {snapshots && (snapshots.length ? <div className="storage-snapshots">
        <label>{t('backupJob.snapshot')}
          <select value={snapshotId} disabled={locked} onChange={(event) => setSnapshotId(event.target.value)}>
            <option value="">{t('backupJob.choose')}</option>
            {snapshots.map(({ id, time }) => <option key={id} value={id}>{localDate(time)} · {id.slice(0, 12)}</option>)}
          </select>
        </label>
        <button className="ghost" type="button" disabled={locked || !selected} onClick={() => run('restore')}>
          {t('backupJob.action.restore')}
        </button>
        {selected && <code>{selected.id}</code>}
      </div> : <p role="status">{t('backupJob.empty')}</p>)}
      <details className="storage-maintenance">
        <summary>{t('backupJob.maintenance')}</summary>
        <p>{t('backupJob.retention', {
          last: fmt(job.keepLast, 0), daily: fmt(job.keepDaily, 0), weekly: fmt(job.keepWeekly, 0), monthly: fmt(job.keepMonthly, 0),
        })}</p>
        {!job.autoPrune && <p className="muted small">{t('backupJob.manualPrune')}</p>}
        <div className="inline">{button('prune-preview')}{button('test')}{button('check')}{button('init')}</div>
        {prune && (prune.ids.length ? <div className="storage-prune">
          <strong>{t('backupJob.pruneCount', { count: fmt(prune.ids.length, 0) })}</strong>
          <ul tabIndex={0}>{prune.ids.map((id) => <li key={id}><code>{id}</code></li>)}</ul>
          <div className="inline">
            {button('prune', 'primary danger-primary')}
            <button type="button" disabled={locked} className="ghost" onClick={() => setPrune(null)}>{t('common.cancel')}</button>
          </div>
        </div> : <p role="status">{t('backupJob.keepAll')}</p>)}
      </details>
      {running && <p role="status">{t('backupJob.running', { action: t('backupJob.action.' + running) })}</p>}
      {message && <p className="banner" role="status">{message}</p>}
      {error && <p className="banner error" role="alert">{error}</p>}
    </div>
  </details>;
}
