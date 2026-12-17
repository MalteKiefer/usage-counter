import { useEffect, useState } from 'react';
import { errorText, fetchStorage, removeStorage, saveStorage, testStorage } from '../api.js';
import { useT } from '../i18n.js';
import { useSubmit } from '../lib/useSubmit.js';
import { useSettingsDetail } from './SettingsDetail.jsx';
import { confirm } from './ConfirmDialog.jsx';
import StorageEntries from './StorageEntries.jsx';
import BackupRow from './BackupRow.jsx';
import Icon from './Icon.jsx';

const providers = ['b2', 's3', 'dropbox', 'webdav', 'sftp'];
const credentials = {
  s3: ['accessKeyId', 'secretAccessKey', 'sessionToken'],
  refresh: ['appKey', 'appSecret', 'refreshToken'],
  access: ['accessToken'],
  sftp: ['password'],
  webdav: ['password'],
};

function StorageForm({ item, buckets, stale, onSaved, onCancel, onBuckets }) {
  const t = useT();
  const editing = Boolean(item.id);
  const [provider, setProvider] = useState(item.provider ?? '');
  const [auth, setAuth] = useState(item.dropboxAuth ?? 'refresh');
  const [changedHost, setChangedHost] = useState(false);
  const config = item.config ?? {};
  const linked = Boolean(item.linked);
  const fields = credentials[provider === 'dropbox' ? auth : provider] ?? [];
  const replaceKeys = !editing || changedHost || (provider === 'dropbox' && item.dropboxAuth !== auth);

  // Credentials are write only. Never copy them into React state or prefill form controls.
  const { saving, submit, error, fail } = useSubmit(async (form) => {
    const data = Object.fromEntries(new FormData(form));
    const { name, enabled, ...values } = data;
    if (linked) Object.assign(values, config);
    for (const key of [...fields, 'endpoint', 'directory']) if (!values[key]) delete values[key];
    if ('port' in values) values.port = Number(values.port);
    try {
      await saveStorage(item.id, { name, enabled: Boolean(enabled), provider, config: values });
      onSaved();
    } finally {
      for (const input of form.querySelectorAll('input[type="password"]')) input.value = '';
    }
  });

  function checkHost(form) {
    if (!editing) return;
    const hosts = ['endpoint', 'host', 'hostKey', 'port', 'username', 'region'];
    setChangedHost(hosts.some((key) => {
      const field = form.elements.namedItem(key);
      return field && field.defaultValue !== field.value;
    }));
  }

  return <form className="storage-editor" autoComplete="off" aria-busy={saving}
    onChange={(event) => checkHost(event.currentTarget)}
    onSubmit={(event) => {
      event.preventDefault();
      if (saving || stale) return;
      const port = Number(event.currentTarget.elements.namedItem('port')?.value);
      if (port < 1024 && port !== 22) fail(t('storage.badPort'));
      else submit(event.currentTarget);
    }}>
    <fieldset disabled={saving || stale}>
      <label>{t('storage.name')}
        <input required name="name" maxLength={80} defaultValue={item.name} placeholder={t('storage.nameExample')} />
      </label>
      <label>{t('storage.provider')}
        <select required disabled={editing} value={provider} onChange={(event) => setProvider(event.target.value)}>
          <option value="">{t('storage.chooseProvider')}</option>
          {providers.map((id) => <option key={id} value={id}>{t('storage.' + id)}</option>)}
        </select>
      </label>
      {linked && <p className="muted small storage-wide">{t('storage.linked')}</p>}
      {provider === 'b2' && <>
        <label className="storage-wide">{t('storage.bucket')}
          <select required name="bucketId" disabled={linked} defaultValue={config.bucketId || (buckets.length === 1 ? buckets[0].id : '')}>
            <option value="">{t('storage.selectBucket')}</option>
            {buckets.map(({ id, name, label }) => <option value={id} key={id}>{label && label !== name ? label + ' · ' : ''}{name}</option>)}
          </select>
        </label>
        <div className="inline storage-wide">
          <button type="button" className="settings-link" onClick={(event) => onBuckets(Object.fromEntries(new FormData(event.currentTarget.form)))}>{t('storage.manageBuckets')}</button>
        </div>
      </>}
      {provider === 's3' && <>
        <label>{t('storage.bucket')}<input name="bucket" disabled={linked} defaultValue={config.bucket} required autoCapitalize="none" /></label>
        <label>{t('storage.region')}
          <input name="region" disabled={linked} defaultValue={config.region} required placeholder="eu-central-1" autoCapitalize="none" />
        </label>
        <label className="storage-wide">{t('storage.s3Endpoint')}
          <input name="endpoint" disabled={linked} type="url" pattern="https://.+" defaultValue={config.endpoint} placeholder="https://s3.example.org" />
        </label>
        <p className="muted small storage-wide">{t('storage.s3Hint')}</p>
      </>}
      {provider === 'webdav' && <label className="storage-wide">{t('storage.url')}
        <input name="endpoint" disabled={linked} type="url" pattern="https://.+" defaultValue={config.endpoint} required
          placeholder="https://cloud.example.org/remote.php/dav/files/user/" />
      </label>}
      {provider === 'sftp' && <>
        <label>{t('storage.host')}<input name="host" disabled={linked} defaultValue={config.host} required autoCapitalize="none" /></label>
        <label>{t('storage.port')}<input name="port" disabled={linked} type="number" min={1} max={65535} defaultValue={config.port ?? 22} required /></label>
        <label className="storage-wide">{t('storage.hostKey')}
          <input name="hostKey" disabled={linked} defaultValue={config.hostKey} required placeholder="SHA256:…" autoCapitalize="none" />
        </label>
        <label className="storage-wide">{t('storage.directory')}
          <input name="directory" disabled={linked} defaultValue={config.directory} placeholder="/documents" autoCapitalize="none" />
        </label>
      </>}
      {['sftp', 'webdav'].includes(provider) && <label>{t('storage.username')}
        <input name="username" disabled={linked} required defaultValue={config.username} autoCapitalize="none" />
      </label>}
      {provider === 'dropbox' && <label className="storage-wide">{t('storage.auth')}
        <select value={auth} onChange={(event) => setAuth(event.target.value)}>
          <option value="refresh">{t('storage.refresh')}</option>
          <option value="access">{t('storage.access')}</option>
        </select>
      </label>}
      {fields.map((key) => <label key={provider + key}>{t('storage.' + key)}
        <input type="password" autoComplete="new-password" name={key} maxLength={4096}
          required={replaceKeys && key !== 'sessionToken'} />
      </label>)}
      {fields.length > 0 && editing && <p className="muted small storage-wide">{t(replaceKeys ? 'storage.reenter' : 'storage.retain')}</p>}
      <label className="storage-wide">{t('storage.prefix')}
        <input name="prefix" maxLength={200} disabled={linked} defaultValue={config.prefix ?? 'usage-documents'} required autoCapitalize="none" />
      </label>
      <p className="muted small storage-wide">{t('storage.prefixHint')}</p>
      <label className="storage-check storage-wide">
        <input type="checkbox" name="enabled" defaultChecked={item.enabled ?? true} />{t('storage.enabled')}
      </label>
    </fieldset>
    {error && <p className="banner error" role="alert">{error}</p>}
    <div className="inline storage-form-actions">
      <button type="button" className="ghost" disabled={saving} onClick={onCancel}>{t('common.cancel')}</button>
      <button type="submit" className="primary" disabled={stale || saving || !provider || (provider === 'b2' && !buckets.length)}>
        {t(saving ? 'common.saving' : 'common.save')}
      </button>
    </div>
  </form>;
}

export default function StorageSettings({ stale, onCreateJob }) {
  const t = useT();
  const [state, setState] = useState(null);
  const [failure, setFailure] = useState(null);
  const [revision, setRevision] = useState(0);
  const [editor, setEditor] = useState(null);
  const [buckets, setBuckets] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const refresh = () => setRevision((value) => value + 1);
  const { error, submit, saving, clearError } = useSubmit(async ({ item, remove }) => {
    setMessage('');
    if (remove) {
      if (item.linked || !await confirm(t('storage.confirmRemoval', { name: item.name }), {
        title: t('storage.removeTarget'), confirmLabel: t('storage.remove'), destructive: true,
      })) return;
      await removeStorage(item.id);
      setMessage(t('storage.targetRemoved', { name: item.name }));
      refresh();
      return;
    }
    await testStorage(item.id);
    setMessage(t('storage.tested', { name: item.name }));
  });

  useEffect(() => {
    if (stale) return;
    const controller = new AbortController();
    fetchStorage(controller.signal).then((result) => {
      if (!controller.signal.aborted) {
        setState(result);
        setFailure(null);
      }
    }).catch((failure) => {
      if (!controller.signal.aborted) setFailure(failure);
    });
    return () => controller.abort();
  }, [revision, stale]);

  function edit(next) {
    setMessage('');
    clearError();
    setEditor(next);
  }
  useSettingsDetail(editor && !buckets ? t(editor.id ? 'storage.edit' : 'storage.add') : null, () => edit(null));
  const locked = stale || saving || Boolean(failure);
  if (buckets) return <section className="storage-entries">
    {failure && <p role="alert" className="banner error">{errorText(failure, t)}</p>}
    <StorageEntries status={state} busy={busy} setBusy={setBusy} refresh={refresh}
      disabled={locked || busy} onStorageBack={() => setBuckets(false)} />
  </section>;

  if (editor) return <StorageForm buckets={state.buckets} item={editor} stale={locked} onCancel={() => edit(null)}
    onBuckets={({ name, enabled, prefix, bucketId }) => {
      setEditor({ ...editor, name, provider: 'b2', enabled: Boolean(enabled), config: editor.linked ? editor.config : { bucketId, prefix } });
      setBuckets(true);
    }} onSaved={() => {
      edit(null);
      setMessage(t('storage.saved'));
      refresh();
    }} />;

  return <section>
    <div className="settings-heading">
      <h3>{t('storage.targets')}</h3>
      <button type="button" className="primary" disabled={locked || !state} onClick={() => edit({})}>
        <Icon name="Plus" size={14} />{t('storage.add')}
      </button>
    </div>
    <p className="muted">{t('storage.hint')}</p>
    {!state && !failure && !stale && <p role="status">{t('app.loading')}</p>}
    {failure && <div role="alert" className="banner error">{errorText(failure, t)}{' '}
      <button type="button" className="ghost" onClick={refresh}>{t('storage.reload')}</button>
    </div>}
    {message && <p className="settings-success" role="status">{message}</p>}
    {error && <p role="alert" className="banner error">{error}</p>}
    {state?.targets.map((item) => (
      <details className="backup-choice" key={item.id}>
        <BackupRow icon="Cloud" title={item.name} description={[t('storage.' + item.provider),
          item.config.prefix && t('storage.documentFolder', { prefix: item.config.prefix })].filter(Boolean).join(' · ')}>
          {!item.enabled && <small>{t('storage.inactive')}</small>}
        </BackupRow>
        <div className="inline storage-actions">
          {item.enabled && <button className="ghost" type="button" disabled={locked}
            onClick={() => onCreateJob(item.id)}>{t('storage.add.jobs')}</button>}
          <button className="ghost" type="button" disabled={locked} onClick={() => submit({ item })}>{t('storage.test')}</button>
          <button className="ghost" type="button" disabled={locked} onClick={() => edit(item)}>{t('storage.editEntry')}</button>
          {item.linked === false && <button className="ghost danger-text" type="button" disabled={locked}
            onClick={() => submit({ item, remove: true })}>{t('storage.removeTarget')}</button>}
        </div>
      </details>
    ))}
  </section>;
}
