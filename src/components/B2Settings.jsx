import { useState } from 'react';
import { errorText, fetchB2Buckets, removeB2Entry, saveB2Entry, testB2Entry } from '../api.js';
import { useT } from '../i18n.js';
import { confirm } from './ConfirmDialog.jsx';

const resources = ['accounts', 'buckets', 'jobs'];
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
        autoCapitalize="none" placeholder="usage-counter-backups" />}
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

function JobFields({ item, accounts, buckets }) {
  const t = useT();
  return <>
    {item.id ? <p className="b2-wide">{[item.id, item.tenant, item.bucket, item.prefix].join(' / ')}</p> : <>
      <label>{t('b2.jobId')}
        <input required name="id" maxLength={64} autoCapitalize="none" placeholder="daily" />
      </label>
      <label>{t('b2.bucket')}
        <select required name="bucketId" defaultValue={buckets.length === 1 ? buckets[0].id : ''}>
          <option value="">{t('b2.selectBucket')}</option>
          {buckets.map(({ id, name, label, accountId }) => <option key={id} value={id}>
            {accounts.find((entry) => entry.id === accountId)?.name} · {label}{name !== label && ' (' + name + ')'}
          </option>)}
        </select>
      </label>
      <label className="b2-wide">{t('b2.prefix')}
        <input required name="prefix" maxLength={256} placeholder="usage-counter/daily" autoCapitalize="none" />
      </label>
      <p className="muted small b2-wide">{t('b2.prefixHint')}</p>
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

export default function B2Settings({ status, disabled, setBusy, refresh, renderJob, hint }) {
  const t = useT();
  const [section, setSection] = useState(null);
  const [editing, setEditing] = useState(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const resource = section ?? (resources.find((key) => !status[key].length) || 'jobs');
  const canAdd = resource === 'accounts' || (resource === 'buckets' ? status.accounts.length : status.buckets.length) > 0;
  const title = (item) => item?.id ? t('b2.edit.' + resource) : t('b2.add.' + resource);

  function change(item, tab = resource) {
    setSection(tab);
    setEditing(item);
    setNotice('');
    setError('');
  }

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

  async function submit(event) {
    event.preventDefault();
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
        change(null, editing.id ? resource : null);
        setNotice(t(!editing.id && resource === 'jobs' ? 'b2.jobSaved' : 'b2.saved'));
      } finally {
        for (const input of form.querySelectorAll('input[type="password"]')) input.value = '';
      }
    });
  }

  async function remove(item) {
    const name = item.name ?? item.id;
    if (!await confirm(t('b2.confirm.remove', { name }), {
      title: t('b2.remove'), confirmLabel: t('b2.remove'), destructive: true,
    })) return;
    await run(async () => {
      await removeB2Entry(resource, item.id);
      setNotice(t('b2.removed'));
    });
  }

  function controls(item) {
    return <>
      {resource !== 'jobs' && <button className="ghost" type="button" disabled={disabled}
        onClick={() => run(async () => {
          await testB2Entry(resource, item.id);
          setNotice(t('b2.verified', { name: item.name }));
        })}>{t('b2.test')}</button>}
      <button className="ghost" type="button" disabled={disabled} onClick={() => change(item)}>{t('b2.edit')}</button>
      <button className="ghost danger-text" type="button" disabled={disabled}
        onClick={() => remove(item)}>{t('b2.remove')}</button>
    </>;
  }

  return <>
    <div className="b2-heading">
      <div className="inline">
        {resources.map((key) => <button key={key} type="button" disabled={disabled} aria-pressed={key === resource}
          className={key === resource ? 'primary' : 'ghost'} onClick={() => change(null, key)}>
          {t('b2.' + key)} ({status[key].length})
        </button>)}
      </div>
      {!editing && canAdd && <button className="ghost" type="button" disabled={disabled}
        onClick={() => change({})}>{title()}</button>}
    </div>
    {!editing && <p className="muted small">{resource === 'jobs' && status.jobs.length ? hint : t('b2.intro.' + resource)}</p>}
    {notice && <p role="status" className="banner">{notice}</p>}
    {editing ? <form className="b2-editor" onSubmit={submit} autoComplete="off">
      <h4>{title(editing)}</h4>
      <fieldset disabled={disabled}>
        {resource === 'accounts' ? <AccountFields item={editing} />
          : resource === 'buckets' ? <BucketFields item={editing} accounts={status.accounts} run={run} />
            : <JobFields item={editing} accounts={status.accounts} buckets={status.buckets} />}
      </fieldset>
      <div className="inline">
        <button type="submit" className="primary" disabled={disabled}>{t('common.save')}</button>
        <button type="button" className="ghost" disabled={disabled} onClick={() => change(null)}>{t('common.cancel')}</button>
      </div>
    </form> : status[resource].map((item) => resource === 'jobs' ? renderJob(item, controls(item))
      : <div className="b2-heading b2-row" key={item.id}>
        <div>
          <strong>{item.label ?? item.name}</strong>
          <p className="muted small">{item.region ?? [status.accounts.find((account) => account.id === item.accountId)?.name, item.name].join(' · ')}</p>
        </div>
        <div className="inline">{controls(item)}</div>
      </div>)}
    {error && <p role="alert" className="banner error">{error}</p>}
  </>;
}
