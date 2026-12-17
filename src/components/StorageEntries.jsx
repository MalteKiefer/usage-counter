import { useState } from 'react';
import { errorText, fetchPrivateBuckets, removeStorage, saveStorage, testStorage } from '../api.js';
import { useT } from '../i18n.js';
import { defaultDestination, destinationError, jobLocation } from '../lib/backupJobs.js';
import { confirm } from './ConfirmDialog.jsx';
import StorageOptions from './StorageOptions.jsx';
import BackupRow from './BackupRow.jsx';
import Icon from './Icon.jsx';
import { useSettingsDetail } from './SettingsDetail.jsx';

const retention = { keepLast: 7, keepDaily: 7, keepWeekly: 4, keepMonthly: 12 };

function AccountFields({ item }) {
  const t = useT();
  return <>
    <label className="storage-wide">{t('storage.accountName')}
      <input name="name" required maxLength={80} defaultValue={item.name} />
    </label>
    <p className="storage-wide muted small">{t(item.id ? 'storage.replaceKeys' : 'storage.keysHint')}</p>
    <label>{t('storage.keyId')}
      <input type="password" autoComplete="new-password" name="keyId" required={!item.id} maxLength={4096} />
    </label>
    <label>{t('storage.applicationKey')}
      <input type="password" autoComplete="new-password" name="applicationKey" required={!item.id} maxLength={4096} />
    </label>
  </>;
}

function BucketFields({ item, accounts, run }) {
  const t = useT();
  const [names, setNames] = useState(null);
  const [account, setAccount] = useState(accounts[0]?.id ?? '');
  const [mode, setMode] = useState('register');
  const label = <label>{t('storage.bucketLabel')}
    <input name="label" required={Boolean(item.id)} maxLength={80} defaultValue={item.label} placeholder={item.name} />
  </label>;
  if (item.id) return <><p className="storage-wide">{item.name}</p>{label}</>;
  return <>
    <label>{t('storage.account')}
      <select required name="accountId" value={account} onChange={(event) => {
        setAccount(event.target.value);
        setNames(null);
      }}>
        {accounts.map(({ id, name, region }) => <option key={id} value={id}>{name} · {region}</option>)}
      </select>
    </label>
    <label>{t('storage.bucketMode')}
      <select name="mode" value={mode} onChange={(event) => setMode(event.target.value)}>
        <option value="register">{t('storage.register')}</option>
        <option value="create">{t('storage.createPrivate')}</option>
      </select>
    </label>
    <label>{t('storage.bucketName')}
      {mode === 'register' && names?.length ? <select required name="name" defaultValue={names.length === 1 ? names[0] : ''}>
        <option value="">{t('storage.selectBucket')}</option>
        {names.map((name) => <option key={name}>{name}</option>)}
      </select> : <input key={account + mode} name="name" required minLength={6} maxLength={63}
        autoCapitalize="none" placeholder="usage-counter-private" />}
    </label>
    {label}
    <p className="muted small storage-wide">{t(mode === 'create' ? 'storage.privateHint' : 'storage.registerHint')}</p>
    {mode === 'register' && <div className="inline storage-wide">
      <button type="button" className="ghost" onClick={() => run(async () => {
        setNames((await fetchPrivateBuckets(account)).buckets);
      })}>{t('storage.discover')}</button>
      {names && <span role="status">{t('storage.discovered', { count: names.length })}</span>}
      {names?.length > 0 && <button type="button" className="ghost"
        onClick={() => setNames(null)}>{t('storage.enterName')}</button>}
    </div>}
  </>;
}

function JobFields({ item, targets }) {
  const t = useT();
  const [selected, setSelected] = useState(() => defaultDestination(targets, item.storageId));
  const [jobId, setJobId] = useState('');
  const [prefix, setPrefix] = useState(null);
  const target = targets.find(({ id, enabled }) => enabled && id === selected);
  return <>
    {item.id ? <p className="storage-wide">{item.id} · {jobLocation(item, t)}</p> : <>
      <label className="storage-wide">{t('backupJob.destination')}
        <select required name="storageId" value={target ? selected : ''} onChange={(event) => setSelected(event.target.value)}>
          <option value="">{t('backupJob.selectDestination')}</option>
          <StorageOptions targets={targets} />
        </select>
      </label>
      <label>{t('backupJob.jobId')}
        <input required name="id" maxLength={64} pattern="[a-zA-Z0-9][a-zA-Z0-9_\-]*" autoCapitalize="none"
          placeholder="daily" value={jobId} onChange={(event) => setJobId(event.target.value)} />
      </label>
      <label>{t('backupJob.prefix')}
        <input required name="prefix" maxLength={256} placeholder="usage-backups/daily" autoCapitalize="none"
          value={prefix ?? (jobId && 'usage-backups/' + jobId)} onChange={(event) => setPrefix(event.target.value)} />
      </label>
      <p className="muted small storage-wide">{t('backupJob.prefixHint')}
        {target?.prefix && ' ' + t('backupJob.separate', { prefix: target.prefix })}
      </p>
    </>}
    <label>{t('backupJob.password')}
      <input type="password" autoComplete="new-password" name="password" required={!item.id} minLength={16} maxLength={4096} />
    </label>
    <label>{t('backupJob.repeat')}
      <input type="password" autoComplete="new-password" name="repeat" required={!item.id} minLength={16} maxLength={4096} />
    </label>
    <p className="storage-wide muted small">{item.id && t('backupJob.leavePassword') + ' '}{t('backupJob.passwordHint')}</p>
    <label>{t('backupJob.interval')}
      <input type="number" name="intervalHours" min={0} max={8760} required defaultValue={item.intervalHours ?? 0} />
    </label>
    <p className="muted small">{t('backupJob.intervalHint')}</p>
    {Object.entries(retention).map(([field, initial]) => <label key={field}>{t('backupJob.' + field)}
      <input name={field} type="number" min={field === 'keepLast' ? 1 : 0} max={10000} required defaultValue={item[field] ?? initial} />
    </label>)}
    <label className="storage-wide storage-check">
      <input type="checkbox" name="autoPrune" defaultChecked={item.autoPrune ?? false} />
      {t('backupJob.autoPrune')}
    </label>
  </>;
}

export default function StorageEntries({ status, disabled, busy, setBusy, refresh, renderJob, onStorageBack, onStorage, initialStorageId }) {
  const t = useT();
  const { targets } = status;
  const hasDestination = targets.some((entry) => entry.enabled);
  const [editor, setEditor] = useState(() => initialStorageId && hasDestination
    ? { resource: 'jobs', item: { storageId: initialStorageId } } : null);
  const [dirty, setDirty] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const resource = editor?.resource;
  const editing = editor?.item;

  function change(next) {
    setEditor(next);
    setDirty(false);
    setNotice('');
    setError('');
  }

  useSettingsDetail(editing ? t((editing.id ? 'storage.edit.' : 'storage.add.') + resource)
    : onStorageBack ? t('storage.manageBuckets') : null, () => {
    if (!busy) {
      if (editing) change(null);
      else onStorageBack?.();
    }
  });

  async function run(task) {
    if (disabled) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await task();
    } catch (failure) {
      setError(errorText(failure, t));
    } finally {
      setBusy(false);
      refresh();
    }
  }

  function checkChanges(form) {
    // Existing entries have only inputs. Keep credentials out of React state.
    setDirty([...form.querySelectorAll('input')].some((input) =>
      input.type === 'checkbox' ? input.checked !== input.defaultChecked : input.value !== input.defaultValue));
  }

  async function submit(event) {
    event.preventDefault();
    if (disabled || (editing.id && !dirty)) return;
    const form = event.currentTarget;
    const values = Object.fromEntries(new FormData(form));
    if (resource === 'accounts') {
      if (!values.keyId && !values.applicationKey) {
        delete values.keyId;
        delete values.applicationKey;
      } else if (!values.keyId || !values.applicationKey) return setError(t('storage.bothKeys'));
    } else if (resource === 'buckets') {
      if (!values.label) delete values.label;
      if (values.mode === 'create') {
        if (!await confirm(t('storage.confirm.create', { name: values.name }), {
          title: t('storage.createPrivate'), confirmLabel: t('storage.createPrivate'),
        })) return;
        values.confirm = 'create';
      }
    } else {
      if (!editing.id) {
        const message = destinationError(targets, values.storageId, values.prefix);
        if (message) return setError(t(message));
      }
      if (values.password !== values.repeat) return setError(t('backupJob.mismatch'));
      delete values.repeat;
      if (!values.password) delete values.password;
      for (const key of ['intervalHours', ...Object.keys(retention)]) values[key] = Number(values[key]);
      values.autoPrune = values.autoPrune === 'on';
      if (values.autoPrune && !await confirm(t('backupJob.confirm.automatic'), { destructive: true })) return;
    }
    await run(async () => {
      try {
        await saveStorage(editing.id, values, resource);
      } finally {
        for (const input of form.querySelectorAll('input[type="password"]')) input.value = '';
        if (editing.id) checkChanges(form);
      }
      change(null);
      setNotice(t(!editing.id && resource === 'jobs' ? 'backupJob.jobSaved' : 'storage.entrySaved'));
    });
  }

  async function remove(kind, item) {
    const name = item.name ?? item.id;
    if (!await confirm(t('storage.confirm.remove', { name }), {
      title: t('storage.remove'), confirmLabel: t('storage.remove'), destructive: true,
    })) return;
    await run(async () => {
      await removeStorage(item.id, kind);
      setNotice(t('storage.removed'));
    });
  }

  function controls(kind, item) {
    return <>
      {kind !== 'jobs' && <button className="ghost" type="button" disabled={disabled}
        onClick={() => run(async () => {
          await testStorage(item.id, kind);
          setNotice(t('storage.verified', { name: item.name }));
        })}>{t('storage.test')}</button>}
      <button className="ghost" type="button" disabled={disabled} onClick={() => change({ resource: kind, item })}>{t('storage.editEntry')}</button>
      <button className="ghost danger-text" type="button" disabled={disabled}
        onClick={() => remove(kind, item)}>{t('storage.remove')}</button>
    </>;
  }

  function group(kind) {
    // Surface the next setup step only once its prerequisite exists.
    if (kind === 'jobs' && !hasDestination && !status.jobs.length) return null;
    if (kind === 'buckets' && !status.accounts.length) return null;
    const entries = status[kind];
    const first = entries.length === 0;
    return <section className="storage-group" key={kind}>
      <div className="settings-heading">
        <h3>{t('storage.' + kind)}</h3>
        {(kind !== 'jobs' || hasDestination) && <button className={first || kind === 'jobs' ? 'primary' : 'ghost'}
          type="button" disabled={disabled} onClick={() => change({ resource: kind, item: {} })}>
          <Icon name="Plus" size={14} />{t('storage.add.' + kind)}
        </button>}
      </div>
      {first && <p className="muted">{t('storage.intro.' + kind)}</p>}
      {entries.map((item) => kind === 'jobs' ? renderJob(item, controls(kind, item))
        : <details key={item.id} className="backup-choice">
          <BackupRow icon={kind === 'accounts' ? 'KeyRound' : 'HardDrive'} title={item.label ?? item.name}
            description={item.region ?? [status.accounts.find((account) => account.id === item.accountId)?.name,
              item.name].filter(Boolean).join(' · ')} />
          <div className="inline storage-actions">{controls(kind, item)}</div>
        </details>)}
    </section>;
  }

  return <>
    {notice && <p role="status" className="banner">{notice}</p>}
    {editing ? <form className="storage-editor" onSubmit={submit} autoComplete="off"
      onChange={(event) => { if (editing.id) checkChanges(event.currentTarget); }}>
      <fieldset disabled={disabled}>
        {resource === 'accounts' ? <AccountFields item={editing} />
          : resource === 'buckets' ? <BucketFields item={editing} accounts={status.accounts} run={run} />
            : <JobFields item={editing} targets={targets} />}
      </fieldset>
      <div className="inline storage-form-actions">
        <button type="button" className="ghost" disabled={busy} onClick={() => change(null)}>{t('common.cancel')}</button>
        {(!editing.id || dirty) && <button type="submit" className="primary" disabled={disabled}>{t('common.save')}</button>}
      </div>
    </form> : <>
      <div className="storage-heading">
        <p className="muted">{t(onStorageBack ? 'storage.bucketHint' : 'backupJob.overview')}</p>
        <button type="button" aria-label={t('storage.reload')} title={t('storage.reload')}
          className="icon" disabled={busy} onClick={refresh}><Icon name="RefreshCw" /></button>
      </div>
      {onStorageBack ? ['accounts', 'buckets'].map(group) : <>
        {group('jobs')}
        <section className="backup-other">
          <BackupRow icon="HardDrive" title={t('settingsPage.storage')}
            description={t(hasDestination ? 'storage.manageTargets' : 'storage.addTarget')}
            onClick={onStorage} disabled={disabled} />
        </section>
      </>}
      {!onStorageBack && <details className="storage-scope">
        <summary>{t('backupJob.contents')}</summary>
        <p className="muted">{t('backupJob.scope')}</p>
      </details>}
    </>}
    {error && <p role="alert" className="banner error">{error}</p>}
  </>;
}
