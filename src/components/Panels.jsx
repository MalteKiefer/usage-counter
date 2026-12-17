import { useId, useRef, useState } from 'react';
import BackupJobs from './BackupJobs.jsx';
import BackupRow from './BackupRow.jsx';
import { useSettingsDetail } from './SettingsDetail.jsx';
import { useT } from '../i18n.js';
import { fmt, formatDecimalInput, nowLocalInput, parseDecimalInput, parseQuantity } from '../lib/format.js';
import QuantityField from './QuantityField.jsx';
import { useSubmit } from '../lib/useSubmit.js';
import { tankUnitLabel } from '../lib/units.js';
import { DEFAULT_LPG_DENSITY, isWoodFuel, KWH_KINDS, METER_KINDS, SERIAL_KINDS, storageUnit, TANK_KINDS } from '../lib/meters.js';
import { errorText, fetchBackup, previewBackup, restoreBackup } from '../api.js';
import { BackupFileError, encryptBackup, minBackupPasswordLength, readBackup } from '../lib/backupFile.js';
import { confirm } from './ConfirmDialog.jsx';
import { SortHeader, TableTools, useDataTable } from './DataTable.jsx';

// Object and meter forms share the same detail view inside settings.
function EditorActions({ busy, dirty, onCancel, onRemove, removeLabel, submitLabel }) {
  const t = useT();
  return <div className="editor-actions">
    {onRemove && <button type="button" className="ghost danger-text" onClick={onRemove} disabled={busy}>{removeLabel}</button>}
    {onCancel && <button type="button" className="ghost" onClick={onCancel} disabled={busy}>{t('common.cancel')}</button>}
    {dirty && <button type="submit" className="primary" disabled={busy}>{busy ? t('common.saving') : submitLabel}</button>}
  </div>;
}

export function ObjectPanel({ object, onSave, onDelete, onClose }) {
  const t = useT();
  const [name, setName] = useState(object?.name ?? '');
  const zoneList = useId();
  const [timeZone, setTimeZone] = useState(() => object ? object.time_zone ?? '' : Intl.DateTimeFormat().resolvedOptions().timeZone);
  const { error, saving: busy, submit: save } = useSubmit((change) => change(), onClose);
  const dirty = !object || name !== object.name || timeZone !== (object.time_zone ?? '');

  function submit(e) {
    e.preventDefault();
    const change = timeZone && !object?.time_zone ? { name, time_zone: timeZone } : { name };
    if (!busy && dirty) void save(() => onSave(change, object?.id ?? null));
  }

  async function remove() {
    if (!(await confirm(t('object.deleteConfirm', { name: object.name }), {
      title: t('object.delete'),
      confirmLabel: t('common.delete'),
      destructive: true,
    }))) return;
    await save(() => onDelete(object.id));
  }

  return (
    <form className="form settings-editor" onSubmit={submit} aria-busy={busy}>
      <label>
        {t('object.name')}
        <input type="text" maxLength={100} placeholder={t('object.nameExample')} value={name} onChange={(e) => setName(e.target.value)} required disabled={busy} />
      </label>
      <label>
        {t('object.timeZone')}
        <input value={timeZone} onChange={(event) => setTimeZone(event.target.value)} disabled={busy}
          list={object?.time_zone ? undefined : zoneList} readOnly={Boolean(object?.time_zone)} required={!object} />
        {!object?.time_zone && <datalist id={zoneList}>
          <option value="UTC" />
          {Intl.supportedValuesOf('timeZone').map((zone) => <option key={zone} value={zone} />)}
        </datalist>}
        {!object?.time_zone && <span className="muted small">{t(object ? 'object.legacyTimeZoneHint' : 'object.timeZoneHint')}</span>}
      </label>
      {error && <div className="banner error" role="alert">{error}</div>}
      <EditorActions busy={busy} dirty={dirty} onCancel={onClose} onRemove={object && onDelete && remove}
        removeLabel={t('object.delete')} submitLabel={t(object ? 'object.save' : 'object.create')} />
    </form>
  );
}

const tankValue = (text) => (text === '' ? null : parseQuantity(text));
const densityValue = (text) => (text === '' ? null : parseDecimalInput(text));
const decimalInput = (value) => value == null ? '' : formatDecimalInput(value);

export function MeterPanel({ meter, meters, onSave, onDelete, onClose, children }) {
  const t = useT();
  const hintId = useId();
  const [kind, setKind] = useState(meter?.kind ?? 'oil');
  const [name, setName] = useState(meter?.name ?? '');
  const [serial, setSerial] = useState(meter?.serial ?? '');
  const [tankSize, setTankSize] = useState(() => decimalInput(meter?.tank_size));
  const [tankUnit, setTankUnit] = useState(() => storageUnit(kind, meter?.tank_unit));
  const [density, setDensity] = useState(() => decimalInput(meter?.tank_density));
  const kWh = KWH_KINDS.includes(kind);
  const [subOf, setSubOf] = useState('');
  const { error, saving: busy, submit: save, fail, clearError } = useSubmit((change) => change(), onClose);
  const waterMeters = meters.filter((m) => m.kind === 'water' && m.sub_of == null);
  const parent = waterMeters.find((m) => m.id === meter?.sub_of);
  const capacityUnit = tankUnitLabel(storageUnit(kind, tankUnit));
  const dirty = !meter || name !== meter.name || serial !== (meter.serial ?? '') ||
    tankSize !== decimalInput(meter.tank_size) || tankUnit !== storageUnit(kind, meter.tank_unit) ||
    density !== decimalInput(meter.tank_density);

  function submit(event) {
    event.preventDefault();
    if (busy || !dirty) return;
    const body = { name };
    if (!meter) {
      body.kind = kind;
      body.sub_of = kind === 'water' && subOf !== '' ? Number(subOf) : null;
    }
    if (SERIAL_KINDS.includes(kind)) body.serial = serial;
    if (TANK_KINDS.includes(kind)) {
      body.tank_size = tankValue(tankSize);
      body.tank_unit = storageUnit(kind, tankUnit);
    }
    if (kind === 'gas') body.tank_density = densityValue(density);
    if (Number.isNaN(body.tank_size) || Number.isNaN(body.tank_density)) {
      fail(t('form.invalidNumber'));
      return;
    }
    void save(() => onSave(body));
  }

  async function remove() {
    if (!(await confirm(t('meter.deleteConfirm', { name: meter.name }), {
      title: t('meter.delete'),
      confirmLabel: t('common.delete'),
      destructive: true,
    }))) return;
    await save(() => onDelete(meter.id));
  }

  return (
    <form className="form settings-editor" onSubmit={submit} aria-busy={busy}>
      {meter ? <div className="settings-row">{t('meter.kind')}<span>{t(`kind.${kind}`)}</span></div> : (
        <label>
          {t('meter.kind')}
          <select value={kind} aria-describedby={kWh ? hintId : undefined} disabled={busy} onChange={(e) => {
            setKind(e.target.value);
            setTankSize('');
            setDensity('');
            setTankUnit('l');
            setSubOf('');
            clearError();
          }}>
            {METER_KINDS.map((kindOption) => (
              <option key={kindOption} value={kindOption}>{t(`kind.${kindOption}`)}</option>
            ))}
          </select>
        </label>
      )}
      {kWh && <p className="muted small" id={hintId}>{t(`meter.register.${kind}`)}</p>}
      <label>
        {t('meter.name')}
        <input type="text" maxLength={100} placeholder={t(`kind.${kind}`)} value={name} onChange={(e) => setName(e.target.value)} required disabled={busy} />
      </label>
      {SERIAL_KINDS.includes(kind) && (
        <label>
          {t('meter.serial')}
          <input type="text" maxLength={50} value={serial} onChange={(e) => setSerial(e.target.value)} disabled={busy} />
          {!meter && <span className="muted small">{t('meter.serialHint')}</span>}
        </label>
      )}
      {TANK_KINDS.includes(kind) && (
        <QuantityField label={`${t(isWoodFuel(kind) ? 'stock.optionalSize' : 'object.tankSize')} (${capacityUnit})`}
          unit={capacityUnit} placeholder={t(isWoodFuel(kind) ? 'stock.sizeHint' : 'meter.tankHint')}
          value={tankSize} onChange={setTankSize} disabled={busy} />
      )}
      {kind === 'gas' && <>
        <label>
          {t('meter.tankUnit')}
          <select value={tankUnit} onChange={(e) => setTankUnit(e.target.value)} disabled={busy}>
            <option value="l">{t('unit.litre')}</option>
            <option value="kg">{t('unit.kilo')}</option>
          </select>
        </label>
        <label>
          {t('meter.density')}
          <input type="text" inputMode="decimal" placeholder={fmt(DEFAULT_LPG_DENSITY, 2)}
            value={density} onChange={(e) => setDensity(e.target.value)} disabled={busy} />
          <span className="muted small">{t('meter.densityHint')}</span>
        </label>
      </>}
      {parent && <div className="settings-row">{t('house.main')}<span>{parent.name}</span></div>}
      {!meter && kind === 'water' && waterMeters.length > 0 && (
        <label>
          {t('meter.sub')}
          <select value={subOf} onChange={(e) => setSubOf(e.target.value)} disabled={busy}>
            <option value="">{t('meter.none')}</option>
            {waterMeters.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
          </select>
          <span className="muted small">{t('meter.subHint')}</span>
        </label>
      )}
      {children}
      {error && <div className="banner error" role="alert">{error}</div>}
      <EditorActions busy={busy} dirty={dirty} onCancel={onClose} onRemove={meter && onDelete && remove}
        removeLabel={t('meter.delete')} submitLabel={t(meter ? 'common.save' : 'meter.create')} />
    </form>
  );
}

function BackupDownload({ recovery, busy, setBusy, onClose }) {
  const t = useT();
  const [error, setError] = useState(null);
  const passwordInput = useRef(null);
  const repeatInput = useRef(null);
  const available = Boolean(globalThis.crypto?.subtle);

  function submit(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const password = passwordInput.current.value;
    if (password.trim().length < minBackupPasswordLength) return setError(t('backup.passwordLength'));
    if (password !== repeatInput.current.value) return setError(t('backup.passwordMismatch'));
    form.reset();
    download(password);
  }

  async function download(password) {
    const plain = password === null;
    if (plain && !(await confirm(t('backup.plainWarning'), {
      title: t('backup.plain'), confirmLabel: t('backup.plain'), destructive: true,
    }))) return;
    setBusy(true);
    setError(null);
    try {
      const blob = await fetchBackup(recovery);
      const url = URL.createObjectURL(plain ? blob : await encryptBackup(blob, password));
      const link = document.createElement('a');
      link.href = url;
      link.download = `usage-counter-${recovery ? 'recovery' : 'backup'}-${nowLocalInput().slice(0, 10)}.${plain ? 'json' : 'ucbackup'}`;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      onClose();
    } catch (err) {
      setError(err instanceof BackupFileError ? t(err.message) : errorText(err, t));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="form backup-password" onSubmit={submit}>
      <p>{t(recovery ? 'backup.recoveryHint' : 'backup.hint')}</p>
      {available ? <>
        <p>{t('backup.passwordHint')}</p>
        <div className="grid-2">
          <label>{t('backup.password')}
            <input type="password" ref={passwordInput} autoComplete="new-password" minLength={minBackupPasswordLength} required disabled={busy} />
          </label>
          <label>{t('backup.repeatPassword')}
            <input type="password" ref={repeatInput} autoComplete="new-password" required disabled={busy} />
          </label>
        </div>
      </> : <p className="banner error" role="alert">{t('backup.cryptoUnavailable')}</p>}
      <div className="inline">
        {available && <button className="primary" type="submit" disabled={busy}>{t('backup.encrypt')}</button>}
        <button type="button" className="ghost" disabled={busy} onClick={() => download(null)}>{t('backup.plain')}</button>
      </div>
      {error && <div className="banner error" role="alert">{error}</div>}
    </form>
  );
}

function restoreImpact({ current, incoming, grants }, t) {
  // Tariffs are embedded in meter records, so count them only in the breakdown.
  const total = (rows) => rows.objects + rows.meters + rows.readings + rows.refills + rows.tankLevels + rows.contractDocuments + (rows.documents ?? 0);
  return t('backup.impact', {
    current: fmt(total(current), 0), incoming: fmt(total(incoming), 0), grants: fmt(grants, 0),
    documents: fmt(current.contractDocuments + (current.documents ?? 0), 0),
    newDocuments: fmt(incoming.contractDocuments + (incoming.documents ?? 0), 0),
    tariffs: fmt(current.tariffs, 0), newTariffs: fmt(incoming.tariffs, 0),
  });
}

const localBackupActions = [
  { icon: 'Download', title: 'settingsPage.exportTitle', description: 'backup.include' },
  { restore: true, icon: 'Upload', title: 'settingsPage.restoreTitle', description: 'backup.checkFile' },
  { recovery: true, icon: 'History', title: 'backup.recoveryTitle', description: 'backup.previous' },
];

export function BackupPanel({ onRestored, canAdminister = false, section, onSection, initialStorageId }) {
  const t = useT();
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [encryptedFile, setEncryptedFile] = useState(null);
  const [preview, setPreview] = useState(null);
  const [action, setAction] = useState(null);
  const fileInput = useRef(null);
  const passwordInput = useRef(null);

  function back() {
    if (busy) return;
    setPreview(null);
    setError(null);
    setEncryptedFile(null);
    setAction(null);
  }

  useSettingsDetail(preview ? t('backup.preview') : action && t(action.title), back);

  async function review(name, text) {
    const counts = await previewBackup(text);
    setPreview({ name, text, counts });
    setEncryptedFile(null);
  }

  async function inspectRemote(name, readText) {
    setPreview(null);
    setEncryptedFile(null);
    setError(null);
    await review(name, await readText());
  }

  function choose(event) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setPreview(null);
    setEncryptedFile(null);
    inspect(file);
  }

  function unlock(event) {
    event.preventDefault();
    const form = event.currentTarget;
    inspect(encryptedFile, passwordInput.current.value);
    form.reset();
  }

  async function inspect(file, password) {
    setError(null);
    setBusy(true);
    try {
      const text = await readBackup(file, password);
      if (text === null) return setEncryptedFile(file);
      await review(file.name, text);
    } catch (err) {
      setError(err instanceof BackupFileError ? t(err.message) : errorText(err, t));
    } finally {
      setBusy(false);
    }
  }

  async function replace() {
    if (!(await confirm(t('backup.restoreConfirm', { impact: restoreImpact(preview.counts, t) }), {
      title: t('settingsPage.restoreTitle'),
      confirmLabel: t('backup.restore'),
      destructive: true,
    }))) return;
    setBusy(true);
    setError(null);
    try {
      await restoreBackup(preview.text, preview.counts.previewId);
      setPreview(null);
      setAction(null);
      await onRestored();
    } catch (err) {
      if (err.code === 'backup.previewChanged') setPreview(null);
      setError(errorText(err, t));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="settings-backup" aria-busy={busy}>
      {error && <div className="banner error" role="alert">{error}</div>}
      {preview && <section className="panel" aria-label={t('backup.preview')}>
        <p>{preview.name}</p>
        <div className="banner" role="status">
          <strong>{restoreImpact(preview.counts, t)}</strong>
          <p>{t('backup.accessHint')}</p>
          {preview.counts.current.documents > 0 && <p className="danger-text">
            {t(preview.counts.incoming.documents ? 'backup.replaceLibrary' : 'backup.noLibrary')}
          </p>}
          {preview.counts.version < 5 && (preview.counts.current.contractDocuments > 0 || preview.counts.current.tariffs > 0) &&
            <p className="danger-text">{t('backup.legacyWarning')}</p>}
        </div>
        <BackupPreviewTable counts={preview.counts} t={t} />
        <p>{t('backup.recoveryHint')}</p>
        <div className="inline">
          <button type="button" className="primary" onClick={replace} disabled={busy}>{t('backup.restore')}</button>
          <button type="button" className="ghost" onClick={back} disabled={busy}>{t('common.cancel')}</button>
        </div>
      </section>}
      {section === 'jobs' && <div hidden={Boolean(preview)}>
        {canAdminister
          ? <BackupJobs busy={busy} setBusy={setBusy} onInspect={inspectRemote}
            onStorage={() => onSection('storage')} initialStorageId={initialStorageId} />
          : <p className="muted small">{t('backupJob.setup')}</p>}
      </div>}
      {!preview && action?.restore &&
        <div className="form backup-password">
          <p>{t('settingsPage.restoreHint')}</p>
          <div className="inline">
            <button type="button" className="ghost" onClick={() => fileInput.current.click()} disabled={busy}>
              {t('backup.inspect')}
            </button>
            <input ref={fileInput} type="file" accept=".ucbackup,application/json,.json" onChange={choose} hidden />
          </div>
          {encryptedFile && <form className="form" onSubmit={unlock}>
            <p>{encryptedFile.name}</p>
            <label>{t('backup.password')}
              <input type="password" ref={passwordInput} autoComplete="off" disabled={busy} required />
            </label>
            <div className="inline">
              <button className="primary" type="submit" disabled={busy}>{t('backup.decrypt')}</button>
              <button type="button" className="ghost" disabled={busy}
                onClick={() => { setEncryptedFile(null); setError(null); }}>{t('common.cancel')}</button>
            </div>
          </form>}
        </div>}
      {!preview && action && !action.restore &&
        <BackupDownload recovery={action.recovery} busy={busy} setBusy={setBusy} onClose={back} />}
      {!preview && !action && section !== 'jobs' && <>
        <h3>{t('backup.local')}</h3>
        {localBackupActions.map((entry) => (
          <BackupRow key={entry.title} icon={entry.icon} title={t(entry.title)} description={t(entry.description)}
            disabled={busy} onClick={() => { setError(null); setAction(entry); }} />
        ))}
        {canAdminister && <section className="backup-other">
          <h3>{t('backup.automatic')}</h3>
          <BackupRow icon="HardDrive" title={t('settingsPage.storage')} description={t('storage.manageTargets')}
            disabled={busy} onClick={() => onSection('storage')} />
          <BackupRow icon="Cloud" title={t('settingsPage.jobs')} description={t('backup.cloud')}
            disabled={busy} onClick={() => onSection('jobs')} />
        </section>}
      </>}
    </section>
  );
}

function BackupPreviewTable({ counts, t }) {
  const records = Object.entries({ ...counts.incoming, documents: counts.incoming.documents ?? 0 }).map(([key, incoming]) => ({
    key, label: t(`backup.count.${key}`), current: counts.current[key] ?? 0, incoming,
  }));
  const columns = [
    { key: 'type', label: t('backup.recordType'), value: (row) => row.label },
    { key: 'current', label: t('backup.current'), value: (row) => row.current, text: (row) => fmt(row.current, 0) },
    { key: 'incoming', label: t('backup.incoming'), value: (row) => row.incoming, text: (row) => fmt(row.incoming, 0) },
  ];
  const table = useDataTable(records, columns);

  return (
    <>
      <TableTools table={table} />
      <div className="table-wrap" role="region" aria-label={t('backup.preview')} tabIndex={0}>
        <table aria-label={t('backup.preview')}>
          <thead>
            <tr>{columns.map((column) => <SortHeader key={column.key} table={table} column={column} />)}</tr>
          </thead>
          <tbody>
            {table.rows.map((row) => (
              <tr key={row.key}>
                <th scope="row">{row.label}</th>
                <td>{columns[1].text(row)}</td>
                <td>{columns[2].text(row)}</td>
              </tr>
            ))}
            {table.rows.length === 0 && <tr><td colSpan={columns.length} className="muted">{t('table.noResults')}</td></tr>}
          </tbody>
        </table>
      </div>
    </>
  );
}
