import { useState } from 'react';
import { errorText, fetchB2Buckets, removeB2Entry, saveB2Entry, testB2Entry } from '../api.js';
import { useT } from '../i18n.js';
import { backupDestinations, defaultDestination, jobDestination, jobLocation } from '../lib/backupJobs.js';
import { confirm } from './ConfirmDialog.jsx';
import BackupRow from './BackupRow.jsx';
import Icon from './Icon.jsx';
import { useSettingsDetail } from './SettingsDetail.jsx';

const retention = { keepLast: 7, keepDaily: 7, keepWeekly: 4, keepMonthly: 12 };

function AccountFields({ item }) {
  const t = useT();
  return <>
    <label className="b2-wide">{t('b2.accountName')}
      <input name="name" required maxLength={80} defaultValue={item.name} />
    </label>
    <p className="b2-wide muted small">{t(item.id ? 'b2.replaceKeys' : 'b2.keysHint')}</p>
    <label>{t('b2.keyId')}
      <input type="password" autoComplete="new-password" name="keyId" required={!item.id} maxLength={4096} />
    </label>
    <label>{t('b2.applicationKey')}
      <input type="password" autoComplete="new-password" name="applicationKey" required={!item.id} maxLength={4096} />
    </label>
  </>;
}

function BucketFields({ item, accounts, run }) {
  const t = useT();
  const [names, setNames] = useState(null);
  const [account, setAccount] = useState(accounts[0]?.id ?? '');
  const [mode, setMode] = useState('register');
  const label = <label>{t('b2.bucketLabel')}
    <input name="label" required={Boolean(item.id)} maxLength={80} defaultValue={item.label} placeholder={item.name} />
  </label>;
  if (item.id) return <><p className="b2-wide">{item.name}</p>{label}</>;
  return <>
    <label>{t('b2.account')}
      <select required name="accountId" value={account} onChange={(event) => {
        setAccount(event.target.value);
        setNames(null);
      }}>
        {accounts.map(({ id, name, region }) => <option key={id} value={id}>{name} · {region}</option>)}
      </select>
    </label>
    <label>{t('b2.bucketMode')}
      <select name="mode" value={mode} onChange={(event) => setMode(event.target.value)}>
        <option value="register">{t('b2.register')}</option>
        <option value="create">{t('b2.createPrivate')}</option>
      </select>
    </label>
    <label>{t('b2.bucketName')}
      {mode === 'register' && names?.length ? <select required name="name" defaultValue={names.length === 1 ? names[0] : ''}>
        <option value="">{t('b2.selectBucket')}</option>
        {names.map((name) => <option key={name}>{name}</option>)}
      </select> : <input key={account + mode} name="name" required minLength={6} maxLength={63}
        autoCapitalize="none" placeholder="usage-counter-private" />}
    </label>
    {label}
    <p className="muted small b2-wide">{t(mode === 'create' ? 'b2.privateHint' : 'b2.registerHint')}</p>
    {mode === 'register' && <div className="inline b2-wide">
      <button type="button" className="ghost" onClick={() => run(async () => {
        setNames((await fetchB2Buckets(account)).buckets);
      })}>{t('b2.discover')}</button>
      {names && <span role="status">{t('b2.discovered', { count: names.length })}</span>}
      {names?.length > 0 && <button type="button" className="ghost"
        onClick={() => setNames(null)}>{t('b2.enterName')}</button>}
    </div>}
  </>;
}

function JobFields({ item, destinations }) {
  const t = useT();
  const [selected, setSelected] = useState(() => defaultDestination(destinations, item.storageId));
  const [jobId, setJobId] = useState('');
  const [prefix, setPrefix] = useState(null);
  const target = destinations.find(({ key, enabled }) => enabled && key === selected);
  const options = (field, label) => {
    const choices = destinations.filter((entry) => entry[field]);
    return choices.length > 0 && <optgroup label={label}>
      {choices.map(({ key, label, enabled }) => <option key={key} value={key} disabled={!enabled}>
        {label}{!enabled && ' · ' + t('storage.inactive')}
      </option>)}
    </optgroup>;
  };
  return <>
    {item.id ? <p className="b2-wide">{item.id} · {jobLocation(item, t)}</p> : <>
      <label className="b2-wide">{t('b2.destination')}
        <select required name="destination" value={target ? selected : ''} onChange={(event) => setSelected(event.target.value)}>
          <option value="">{t('b2.selectDestination')}</option>
          {options('storageId', t('settingsPage.storage'))}
          {options('bucketId', t('b2.directBuckets'))}
        </select>
      </label>
      <label>{t('b2.jobId')}
        <input required name="id" maxLength={64} pattern="[a-zA-Z0-9][a-zA-Z0-9_\-]*" autoCapitalize="none"
          placeholder="daily" value={jobId} onChange={(event) => setJobId(event.target.value)} />
      </label>
      <label>{t('b2.prefix')}
        <input required name="prefix" maxLength={256} placeholder="usage-backups/daily" autoCapitalize="none"
          value={prefix ?? (jobId && 'usage-backups/' + jobId)} onChange={(event) => setPrefix(event.target.value)} />
      </label>
      <p className="muted small b2-wide">{t('b2.prefixHint')}
        {target?.prefix && ' ' + t('b2.separate', { prefix: target.prefix })}
      </p>
    </>}
    <label>{t('b2.password')}
      <input type="password" autoComplete="new-password" name="password" required={!item.id} minLength={16} maxLength={4096} />
    </label>
    <label>{t('b2.repeat')}
      <input type="password" autoComplete="new-password" name="repeat" required={!item.id} minLength={16} maxLength={4096} />
    </label>
    <p className="b2-wide muted small">{item.id && t('b2.leavePassword') + ' '}{t('b2.passwordHint')}</p>
    <label>{t('b2.interval')}
      <input type="number" name="intervalHours" min={0} max={8760} required defaultValue={item.intervalHours ?? 0} />
    </label>
    <p className="muted small">{t('b2.intervalHint')}</p>
    {Object.entries(retention).map(([field, initial]) => <label key={field}>{t('b2.' + field)}
      <input name={field} type="number" min={field === 'keepLast' ? 1 : 0} max={10000} required defaultValue={item[field] ?? initial} />
    </label>)}
    <label className="b2-wide b2-check">
      <input type="checkbox" name="autoPrune" defaultChecked={item.autoPrune ?? false} />
      {t('b2.autoPrune')}
    </label>
  </>;
}

export default function B2Settings({ status, disabled, busy, setBusy, refresh, renderJob, onStorageBack, onStorage, initialStorageId }) {
  const t = useT();
  const destinations = backupDestinations(status, t);
  const hasDestination = destinations.some((entry) => entry.enabled);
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

  useSettingsDetail(editing ? t((editing.id ? 'b2.edit.' : 'b2.add.') + resource)
    : onStorageBack ? t('storage.buckets') : null, () => {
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
      } else if (!values.keyId || !values.applicationKey) return setError(t('b2.bothKeys'));
    } else if (resource === 'buckets') {
      if (!values.label) delete values.label;
      if (values.mode === 'create') {
        if (!await confirm(t('b2.confirm.create', { name: values.name }), {
          title: t('b2.createPrivate'), confirmLabel: t('b2.createPrivate'),
        })) return;
        values.confirm = 'create';
      }
    } else {
      if (!editing.id) {
        const destination = jobDestination(destinations, values.destination, values.prefix);
        if (destination.error) return setError(t(destination.error));
        delete values.destination;
        Object.assign(values, destination);
      }
      if (values.password !== values.repeat) return setError(t('b2.mismatch'));
      delete values.repeat;
      if (!values.password) delete values.password;
      for (const key of ['intervalHours', ...Object.keys(retention)]) values[key] = Number(values[key]);
      values.autoPrune = values.autoPrune === 'on';
      if (values.autoPrune && !await confirm(t('b2.confirm.automatic'), { destructive: true })) return;
    }
    await run(async () => {
      try {
        await saveB2Entry(resource, editing.id, values);
      } finally {
        for (const input of form.querySelectorAll('input[type="password"]')) input.value = '';
        if (editing.id) checkChanges(form);
      }
      change(null);
      setNotice(t(!editing.id && resource === 'jobs' ? 'b2.jobSaved' : 'b2.saved'));
    });
  }

  async function remove(kind, item) {
    const name = item.name ?? item.id;
    if (!await confirm(t('b2.confirm.remove', { name }), {
      title: t('b2.remove'), confirmLabel: t('b2.remove'), destructive: true,
    })) return;
    await run(async () => {
      await removeB2Entry(kind, item.id);
      setNotice(t('b2.removed'));
    });
  }

  function controls(kind, item) {
    return <>
      {kind !== 'jobs' && <button className="ghost" type="button" disabled={disabled}
        onClick={() => run(async () => {
          await testB2Entry(kind, item.id);
          setNotice(t('b2.verified', { name: item.name }));
        })}>{t('b2.test')}</button>}
      <button className="ghost" type="button" disabled={disabled} onClick={() => change({ resource: kind, item })}>{t('b2.edit')}</button>
      <button className="ghost danger-text" type="button" disabled={disabled}
        onClick={() => remove(kind, item)}>{t('b2.remove')}</button>
    </>;
  }

  function group(kind) {
    // Surface the next setup step only once its prerequisite exists.
    if (kind === 'jobs' && !hasDestination && !status.jobs.length) return null;
    if (kind === 'buckets' && !status.accounts.length) return null;
    const entries = status[kind];
    const first = entries.length === 0;
    return <section className="b2-group" key={kind}>
      <div className="settings-heading">
        <h3>{t('b2.' + kind)}</h3>
        {(kind !== 'jobs' || hasDestination) && <button className={first || kind === 'jobs' ? 'primary' : 'ghost'}
          type="button" disabled={disabled} onClick={() => change({ resource: kind, item: {} })}>
          <Icon name="Plus" size={14} />{t('b2.add.' + kind)}
        </button>}
      </div>
      {first && <p className="muted">{t('b2.intro.' + kind)}</p>}
      {entries.map((item) => kind === 'jobs' ? renderJob(item, controls(kind, item))
        : <details key={item.id} className="backup-choice">
          <BackupRow icon={kind === 'accounts' ? 'KeyRound' : 'HardDrive'} title={item.label ?? item.name}
            description={item.region ?? [status.accounts.find((account) => account.id === item.accountId)?.name,
              item.name].filter(Boolean).join(' · ')} />
          <div className="inline b2-actions">{controls(kind, item)}</div>
        </details>)}
    </section>;
  }

  return <>
    {notice && <p role="status" className="banner">{notice}</p>}
    {editing ? <form className="b2-editor" onSubmit={submit} autoComplete="off"
      onChange={(event) => { if (editing.id) checkChanges(event.currentTarget); }}>
      <fieldset disabled={disabled}>
        {resource === 'accounts' ? <AccountFields item={editing} />
          : resource === 'buckets' ? <BucketFields item={editing} accounts={status.accounts} run={run} />
            : <JobFields item={editing} destinations={destinations} />}
      </fieldset>
      <div className="inline b2-form-actions">
        <button type="button" className="ghost" disabled={busy} onClick={() => change(null)}>{t('common.cancel')}</button>
        {(!editing.id || dirty) && <button type="submit" className="primary" disabled={disabled}>{t('common.save')}</button>}
      </div>
    </form> : <>
      <div className="b2-heading">
        <p className="muted">{t(onStorageBack ? 'storage.bucketHint' : 'b2.overview')}</p>
        <button type="button" aria-label={t('b2.refresh')} title={t('b2.refresh')}
          className="icon" disabled={busy} onClick={refresh}><Icon name="RefreshCw" /></button>
      </div>
      {onStorageBack ? ['accounts', 'buckets'].map(group) : <>
        {group('jobs')}
        <section className="backup-other">
          <BackupRow icon="HardDrive" title={t('settingsPage.storage')}
            description={t(hasDestination ? 'b2.manageTargets' : 'b2.addTarget')}
            onClick={onStorage} disabled={disabled} />
          <details className="backup-choice">
            <BackupRow icon="Cloud" title={t('storage.b2')} description={t('storage.buckets')} />
            {['accounts', 'buckets'].map(group)}
          </details>
        </section>
      </>}
      {!onStorageBack && <details className="b2-scope">
        <summary>{t('b2.contents')}</summary>
        <p className="muted">{t('b2.scope')}</p>
      </details>}
    </>}
    {error && <p role="alert" className="banner error">{error}</p>}
  </>;
}
