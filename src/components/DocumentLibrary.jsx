import { useEffect, useState } from 'react';
import { errorText, fetchDocument, fetchDocuments, storeDocument, uploadDocument } from '../api.js';
import { useT } from '../i18n.js';
import { fmt, fmtDateTime } from '../lib/format.js';
import { isTankMeter } from '../lib/meters.js';
import { useSubmit } from '../lib/useSubmit.js';
import StorageOptions from './StorageOptions.jsx';
import BackupRow from './BackupRow.jsx';
import DocumentReview, { ReviewedValues } from './DocumentReview.jsx';
import Icon from './Icon.jsx';
import { useSettingsDetail } from './SettingsDetail.jsx';
import './DocumentLibrary.css';

function stamp(ms, zone) {
  return fmtDateTime(new Date(ms).toISOString().slice(0, 16) + 'Z', zone || Intl.DateTimeFormat().resolvedOptions().timeZone);
}

function Destination({ targets, required }) {
  const t = useT();
  return <label>{t('documents.copyTo')}
    <select name="storageId" required={required}>
      {!required && <option value="">{t('documents.local')}</option>}
      <StorageOptions targets={targets} />
    </select>
  </label>;
}

function Upload({ meter, targets, stale, onSaved, onBack }) {
  const t = useT();
  const { saving, error, submit, fail } = useSubmit(async ({ file, kind, storageId }) => {
    onSaved(await uploadDocument(meter.id, file, kind, storageId));
  });

  function upload(event) {
    event.preventDefault();
    if (stale || saving) return;
    const values = Object.fromEntries(new FormData(event.currentTarget));
    const { file } = values;
    if (!file?.size || file.size > 2 * 1024 * 1024 || file.name.length > 150 || !/\.pdf$/i.test(file.name)) {
      fail(t('err.document.invalid'));
      return;
    }
    submit(values);
  }

  return <form className="storage-editor" onSubmit={upload} aria-busy={saving}>
    <h3>{meter.name}</h3>
    <fieldset disabled={stale || saving}>
      <label>{t('documents.kind')}
        <select name="kind">
          <option value="invoice">{t('documents.invoice')}</option>
          <option value="contract">{t('documents.contract')}</option>
          {isTankMeter(meter) && <option value="refill">{t('documents.refill')}</option>}
        </select>
      </label>
      <Destination targets={targets} />
      <label className="storage-wide">{t('contracts.upload')}
        <input type="file" name="file" accept=".pdf,application/pdf" required />
      </label>
    </fieldset>
    <p className="muted">{t('documents.hint')}</p>
    {error && <p className="banner error" role="alert">{error}</p>}
    <div className="inline storage-form-actions">
      <button type="button" className="ghost" onClick={onBack} disabled={saving}>{t('common.cancel')}</button>
      <button type="submit" className="primary" disabled={saving || stale}>
        {t(saving ? 'common.saving' : 'documents.upload')}
      </button>
    </div>
  </form>;
}

function DocumentFile({ item, meter, targets, zone, stale, onSaved }) {
  const t = useT();
  const { error, submit, saving } = useSubmit(async ({ remote, storageId }) => {
    if (storageId) {
      onSaved(await storeDocument(item.id, storageId));
      return;
    }
    const url = URL.createObjectURL(await fetchDocument(item.id, remote));
    const link = document.createElement('a');
    link.href = url;
    link.download = item.filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  const locked = stale || saving;
  return <section className="document-file" aria-busy={saving}>
    <div>
      <h3>{item.filename}</h3>
      <p className="muted">{[meter.name, t('documents.' + item.kind), stamp(item.createdAt, zone),
        fmt(Math.ceil(item.size / 1024), 0) + ' KiB'].join(' · ')}</p>
    </div>
    <div className="settings-actions">
      <button type="button" className="ghost" disabled={locked} onClick={() => submit({ remote: false })}>
        <Icon name="Download" size={14} />{t('contracts.download')}
      </button>
      {item.storageId && <button type="button" className="ghost" disabled={locked} onClick={() => submit({ remote: true })}>
        <Icon name="Cloud" size={14} />{t('documents.remote', { name: item.storageName })}
      </button>}
    </div>
    {!item.storageId && targets.length > 0 && <details className="storage-maintenance">
      <summary>{t('documents.copy')}</summary>
      <form className="storage-snapshots" onSubmit={(event) => {
        event.preventDefault();
        if (!locked) submit({ storageId: new FormData(event.currentTarget).get('storageId') });
      }}>
        <Destination targets={targets} required />
        <button type="submit" className="ghost" disabled={locked}>{t('documents.copy')}</button>
      </form>
    </details>}
    {error && <p className="banner error" role="alert">{error}</p>}
  </section>;
}

function MeterDocuments({ meter, meters, onMeter, object, onApplied, defaultCurrency, stale, onStorage }) {
  const t = useT();
  const zone = object.time_zone;
  const [library, setLibrary] = useState(null);
  const [failure, setFailure] = useState(null);
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState(null);
  const [query, setQuery] = useState('');
  const item = library?.documents.find(({ id }) => id === selected);
  const locked = stale || Boolean(failure);
  const refresh = () => setRevision((value) => value + 1);
  function back() {
    setSelected(null);
    refresh();
  }
  useSettingsDetail(selected === 'upload' ? t('documents.upload') : item && t('documents.' + item.kind), back);

  useEffect(() => {
    if (stale) return;
    const controller = new AbortController();
    fetchDocuments(meter.id, controller.signal).then((result) => {
      if (!controller.signal.aborted) {
        setLibrary(result);
        setFailure(null);
      }
    }).catch((failure) => {
      if (!controller.signal.aborted) setFailure(failure);
    });
    return () => controller.abort();
  }, [meter.id, revision, stale]);

  function update(updated) {
    setLibrary((previous) => ({
      ...previous, documents: [updated, ...previous.documents.filter(({ id }) => id !== updated.id)],
    }));
    setSelected(updated.id);
    refresh();
  }

  const search = query.trim().toLowerCase();
  const rows = library?.documents.filter((entry) => [entry.filename, entry.provider, entry.storageName, t('documents.' + entry.kind)]
    .join(' ').toLowerCase().includes(search)).sort((a, b) => b.createdAt - a.createdAt);
  return <>
    {failure && <div role="alert" className="banner error">{errorText(failure, t)}{' '}
      <button type="button" className="ghost" onClick={refresh}>{t('storage.reload')}</button>
    </div>}
    {selected === 'upload' ? <Upload meter={meter} targets={library.targets} stale={locked} onSaved={update} onBack={back} />
      : item ? <>
        <DocumentFile item={item} meter={meter} targets={library.targets} zone={zone} stale={locked} onSaved={update} />
        {item.appliedAt != null
          ? <ReviewedValues item={item} meter={meter} zone={zone} />
          : <DocumentReview key={item.id} item={item} meter={meter} zone={zone} defaultCurrency={defaultCurrency}
            stale={locked} onSaved={(result) => { update(result); onApplied(); }} />}
      </> : <>
        <div className="document-toolbar">
          <select aria-label={t('nav.meter')} value={meter.id} onChange={(event) => onMeter(Number(event.target.value))}>
            {meters.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
          <button type="button" className="primary" disabled={!library || locked} onClick={() => setSelected('upload')}>
            <Icon name="Upload" size={14} />{t('documents.upload')}
          </button>
        </div>
        {!library && !failure && !stale && <p role="status">{t('app.loading')}</p>}
        {library && (library.documents.length === 0 ? <p className="muted">{t('documents.empty')}</p> : <>
          <input type="search" className="document-search" aria-label={t('documents.search')}
            placeholder={t('documents.search')} value={query} onChange={(event) => setQuery(event.target.value)} />
          {rows.length === 0 && <p role="status">{t('documents.noResults')}</p>}
          {rows.map((entry) => <BackupRow key={entry.id} title={entry.filename} icon="FileText"
            description={[t('documents.' + entry.kind), entry.provider, stamp(entry.createdAt, zone),
              entry.storageName].filter(Boolean).join(' · ')} onClick={() => setSelected(entry.id)}>
            <small className={entry.appliedAt == null ? '' : 'storage-ok'}>
              {t(entry.appliedAt == null ? 'documents.open' : 'documents.reviewed')}
            </small>
          </BackupRow>)}
        </>)}
        {onStorage && <section className="backup-other">
          <BackupRow onClick={onStorage} icon="HardDrive" title={t('settingsPage.storage')} description={t('documents.storage')} />
        </section>}
      </>}
  </>;
}

export default function DocumentLibrary({ meters, object, preferredMeterId, ...props }) {
  const t = useT();
  const [selected, setSelected] = useState(null);
  const preferred = meters?.find(({ id }) => id === preferredMeterId);
  const mains = (meters ?? []).filter(({ sub_of }) => sub_of == null);
  const meter = mains.find(({ id }) => id === (selected ?? preferred?.sub_of ?? preferredMeterId)) ?? mains[0];
  if (!object) return <p className="muted">{t('app.noObject')}</p>;
  if (!meters) return <p role="status">{t('app.loading')}</p>;
  if (!meter) return <p className="muted">{t('app.noMeter', { name: object.name })}</p>;
  return <MeterDocuments key={meter.id} meter={meter} meters={mains} object={object} onMeter={setSelected} {...props} />;
}
