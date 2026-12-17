import { useEffect, useId, useRef, useState } from 'react';
import B2Backups from './B2Backups.jsx';
import { useT } from '../i18n.js';
import { fmt, formatDecimalInput, nowLocalInput, parseDecimalInput, parseQuantity } from '../lib/format.js';
import QuantityField from './QuantityField.jsx';
import { tankUnitLabel } from '../lib/units.js';
import { DEFAULT_LPG_DENSITY, isWoodFuel, METER_KINDS, SERIAL_KINDS, storageUnit, TANK_KINDS } from '../lib/meters.js';
import { errorText, fetchBackup, previewBackup, restoreBackup } from '../api.js';
import { BackupFileError, encryptBackup, minBackupPasswordLength, readBackup } from '../lib/backupFile.js';
import { confirm } from './ConfirmDialog.jsx';
import { SortHeader, TableTools, useDataTable } from './DataTable.jsx';

// Create a new object, or edit the selected one.
export function ObjectPanel({ object, onSave, onDelete, onClose, showHeading = true }) {
  const t = useT();
  const [name, setName] = useState(object?.name ?? '');
  const zoneList = useId();
  const [timeZone, setTimeZone] = useState(() => object ? object.time_zone ?? '' : Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  async function save(change) {
    setBusy(true);
    setError(null);
    try {
      await change();
      onClose?.();
    } catch (err) {
      setError(errorText(err, t));
    } finally {
      setBusy(false);
    }
  }

  function submit(e) {
    e.preventDefault();
    const change = timeZone && !object?.time_zone ? { name, time_zone: timeZone } : { name };
    if (!busy) void save(() => onSave(change, object?.id ?? null));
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
    <section className="card panel">
      {showHeading && <h2>{object ? t('object.edit') : t('object.new')}</h2>}
      <form className="form" onSubmit={submit}>
        <label>
          {t('object.name')}
          <input type="text" maxLength={100} placeholder={t('object.nameExample')} value={name} onChange={(e) => setName(e.target.value)} required />
        </label>
        <label>
          {t('object.timeZone')}
          <input value={timeZone} onChange={(event) => setTimeZone(event.target.value)}
            list={object?.time_zone ? undefined : zoneList} readOnly={Boolean(object?.time_zone)} required={!object} />
          {!object?.time_zone && <datalist id={zoneList}>
            <option value="UTC" />
            {Intl.supportedValuesOf('timeZone').map((zone) => <option key={zone} value={zone} />)}
          </datalist>}
          {!object?.time_zone && <span className="muted small">{t(object ? 'object.legacyTimeZoneHint' : 'object.timeZoneHint')}</span>}
        </label>
        {error && <div className="banner error" role="alert">{error}</div>}
        <div className="inline">
          <button type="submit" className="primary" disabled={busy}>
            {object ? t('object.save') : t('object.create')}
          </button>
          {object && onDelete && (
            <button type="button" className="ghost danger-text" onClick={remove} disabled={busy}>
              {t('object.delete')}
            </button>
          )}
        </div>
      </form>
    </section>
  );
}

// Meters of the selected object: list with edit and delete, and a form to add one.
const tankValue = (text) => (text === '' ? null : parseQuantity(text));
const densityValue = (text) => (text === '' ? null : parseDecimalInput(text));

export function MeterPanel({ meters, onAdd, onUpdate, onDelete }) {
  const t = useT();
  const [kind, setKind] = useState('oil');
  const [name, setName] = useState('');
  const [serial, setSerial] = useState('');
  const [tankSize, setTankSize] = useState('');
  const [tankUnit, setTankUnit] = useState('l');
  const [density, setDensity] = useState('');
  const [subOf, setSubOf] = useState('');
  const [editing, setEditing] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const waterMeters = meters.filter((m) => m.kind === 'water' && m.sub_of == null);
  const nameOf = (id) => meters.find((m) => m.id === id)?.name ?? '';
  const capacityUnit = tankUnitLabel(storageUnit(kind, tankUnit));

  async function submit(e) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const size = TANK_KINDS.includes(kind) ? tankValue(tankSize) : null;
      const lpgDensity = kind === 'gas' ? densityValue(density) : null;
      if (Number.isNaN(size) || Number.isNaN(lpgDensity)) throw new Error(t('form.invalidNumber'));
      await onAdd({
        kind,
        name,
        serial: SERIAL_KINDS.includes(kind) ? serial : null,
        tank_size: size,
        tank_unit: storageUnit(kind, tankUnit),
        tank_density: lpgDensity,
        sub_of: kind === 'water' && subOf !== '' ? Number(subOf) : null,
      });
      setName('');
      setSerial('');
      setTankSize('');
      setTankUnit('l');
      setDensity('');
      setSubOf('');
    } catch (err) {
      setError(errorText(err, t));
    } finally {
      setBusy(false);
    }
  }

  function startEdit(meter) {
    setError(null);
    setEditing({
      id: meter.id,
      kind: meter.kind,
      name: meter.name,
      serial: meter.serial ?? '',
      tank: meter.tank_size == null ? '' : formatDecimalInput(meter.tank_size),
      unit: storageUnit(meter.kind, meter.tank_unit),
      density: meter.tank_density == null ? '' : formatDecimalInput(meter.tank_density),
    });
  }

  async function saveEdit(e) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const body = { name: editing.name };
      if (SERIAL_KINDS.includes(editing.kind)) body.serial = editing.serial;
      if (TANK_KINDS.includes(editing.kind)) {
        body.tank_size = tankValue(editing.tank);
        body.tank_unit = storageUnit(editing.kind, editing.unit);
      }
      if (editing.kind === 'gas') body.tank_density = densityValue(editing.density);
      if ([body.tank_size, body.tank_density].some((value) => value !== undefined && Number.isNaN(value))) {
        throw new Error(t('form.invalidNumber'));
      }
      await onUpdate(editing.id, body);
      setEditing(null);
    } catch (err) {
      setError(errorText(err, t));
    } finally {
      setBusy(false);
    }
  }

  async function remove(meter) {
    if (!(await confirm(t('meter.deleteConfirm', { name: meter.name }), {
      title: t('meter.delete'),
      confirmLabel: t('common.delete'),
      destructive: true,
    }))) return;
    setBusy(true);
    setError(null);
    try {
      await onDelete(meter.id);
    } catch (err) {
      setError(errorText(err, t));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card panel">
      <h2>{t(!onAdd ? 'nav.meters' : meters.length ? 'meter.manage' : 'meter.add')}</h2>
      {!meters.length && !onAdd && <p className="muted">{t('app.askForMeter')}</p>}
      {meters.length > 0 && <ul className="meter-list">
        {meters.map((m) =>
          editing?.id === m.id ? (
            <li key={m.id}>
              <form className="form" onSubmit={saveEdit}>
                <div className="grid-2">
                  <label>
                    {t('meter.name')}
                    <input
                      type="text"
                      maxLength={100}
                      value={editing.name}
                      onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                      required
                    />
                  </label>
                  {SERIAL_KINDS.includes(m.kind) && (
                    <label>
                      {t('meter.serial')}
                      <input
                        type="text"
                        maxLength={50}
                        value={editing.serial}
                        onChange={(e) => setEditing({ ...editing, serial: e.target.value })}
                      />
                    </label>
                  )}
                  {TANK_KINDS.includes(m.kind) && (
                    <QuantityField label={`${t(isWoodFuel(m.kind) ? 'stock.optionalSize' : 'object.tankSize')} (${tankUnitLabel(editing.unit)})`}
                      unit={tankUnitLabel(editing.unit)} placeholder={t(isWoodFuel(m.kind) ? 'stock.sizeHint' : 'meter.tankHint')} value={editing.tank}
                      onChange={(tank) => setEditing({ ...editing, tank })} />
                  )}
                  {m.kind === 'gas' && (
                    <label>
                      {t('meter.tankUnit')}
                      <select value={editing.unit} onChange={(e) => setEditing({ ...editing, unit: e.target.value })}>
                        <option value="l">{t('unit.litre')}</option>
                        <option value="kg">{t('unit.kilo')}</option>
                      </select>
                    </label>
                  )}
                  {m.kind === 'gas' && (
                    <label>
                      {t('meter.density')}
                      <input
                        type="text"
                        inputMode="decimal"
                        placeholder={fmt(DEFAULT_LPG_DENSITY, 2)}
                        value={editing.density}
                        onChange={(e) => setEditing({ ...editing, density: e.target.value })}
                      />
                    </label>
                  )}
                </div>
                <div>
                  <button type="submit" className="primary" disabled={busy}>{t('common.save')}</button>{' '}
                  <button type="button" className="ghost" onClick={() => setEditing(null)} disabled={busy}>{t('common.cancel')}</button>
                </div>
              </form>
            </li>
          ) : (
            <li key={m.id}>
              <span>
                <strong>{m.name}</strong> <span className="muted small">{t(`kind.${m.kind}`)}</span>
                {m.serial && <span className="muted small"> · {t('meter.serial')} {m.serial}</span>}
                {m.sub_of != null && <span className="muted small"> · {nameOf(m.sub_of)}</span>}
              </span>
              {(onUpdate || onDelete) && <span className="row-actions">
                {onUpdate && <button className="ghost" onClick={() => startEdit(m)} disabled={busy}>
                  {t('meter.edit')}<span className="visually-hidden"> {m.name}</span>
                </button>}
                {onDelete && <button className="ghost danger-text" onClick={() => remove(m)} disabled={busy}>
                  {t('common.delete')}<span className="visually-hidden"> {m.name}</span>
                </button>}
              </span>}
            </li>
          ),
        )}
      </ul>}
      {onAdd && <form className="form" onSubmit={submit}>
        <div className="grid-2">
          <label>
            {t('meter.kind')}
            <select value={kind} onChange={(e) => {
              setKind(e.target.value);
              setTankSize('');
              setDensity('');
              setTankUnit('l');
            }}>
              {METER_KINDS.map((kindOption) => (
                <option key={kindOption} value={kindOption}>{t(`kind.${kindOption}`)}</option>
              ))}
            </select>
          </label>
          <label>
            {t('meter.name')}
            <input type="text" maxLength={100} placeholder={t(`kind.${kind}`)} value={name} onChange={(e) => setName(e.target.value)} required />
          </label>
        </div>
        {SERIAL_KINDS.includes(kind) && (
          <label>
            {t('meter.serial')}
            <input type="text" maxLength={50} value={serial} onChange={(e) => setSerial(e.target.value)} />
            <span className="muted small">{t('meter.serialHint')}</span>
          </label>
        )}
        {TANK_KINDS.includes(kind) && (
          <QuantityField label={`${t(isWoodFuel(kind) ? 'stock.optionalSize' : 'object.tankSize')} (${capacityUnit})`}
            unit={capacityUnit} placeholder={t(isWoodFuel(kind) ? 'stock.sizeHint' : 'meter.tankHint')}
            value={tankSize} onChange={setTankSize} />
        )}
        {kind === 'gas' && (
          <label>
            {t('meter.tankUnit')}
            <select value={tankUnit} onChange={(e) => setTankUnit(e.target.value)}>
              <option value="l">{t('unit.litre')}</option>
              <option value="kg">{t('unit.kilo')}</option>
            </select>
          </label>
        )}
        {kind === 'gas' && (
          <label>
            {t('meter.density')}
            <input
              type="text"
              inputMode="decimal"
              placeholder={fmt(DEFAULT_LPG_DENSITY, 2)}
              value={density}
              onChange={(e) => setDensity(e.target.value)}
            />
            <span className="muted small">{t('meter.densityHint')}</span>
          </label>
        )}
        {kind === 'water' && waterMeters.length > 0 && (
          <label>
            {t('meter.sub')}
            <select value={subOf} onChange={(e) => setSubOf(e.target.value)}>
              <option value="">{t('meter.none')}</option>
              {waterMeters.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
            <span className="muted small">{t('meter.subHint')}</span>
          </label>
        )}
        {error && <div className="banner error">{error}</div>}
        <button type="submit" className="primary" disabled={busy}>{t('meter.create')}</button>
      </form>}
    </section>
  );
}

function BackupDownload({ recovery = false, busy, setBusy }) {
  const t = useT();
  const [open, setOpen] = useState(false);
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
      setOpen(false);
    } catch (err) {
      setError(err instanceof BackupFileError ? t(err.message) : errorText(err, t));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="backup-row">
      <div>
        <h3>{t(recovery ? 'backup.recoveryTitle' : 'settingsPage.exportTitle')}</h3>
        <p className="muted">{t(recovery ? 'backup.recoveryHint' : 'backup.hint')}</p>
      </div>
      {open ? (
        <button type="button" className="ghost" disabled={busy} onClick={() => setOpen(false)}>{t('common.cancel')}</button>
      ) : (
        <button type="button" className={recovery ? 'ghost' : 'primary'} disabled={busy}
          onClick={() => { setOpen(true); setError(null); }}>
          {t(recovery ? 'backup.recoveryDownload' : 'backup.download')}
        </button>
      )}
      {open && <form className="form backup-password" onSubmit={submit}>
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
      </form>}
    </div>
  );
}

function restoreImpact({ current, incoming, grants }, t) {
  // Tariffs are embedded in meter records, so count them only in the breakdown.
  const total = (rows) => rows.objects + rows.meters + rows.readings + rows.refills + rows.tankLevels + rows.contractDocuments;
  return t('backup.impact', {
    current: fmt(total(current), 0), incoming: fmt(total(incoming), 0), grants: fmt(grants, 0),
    documents: fmt(current.contractDocuments, 0), newDocuments: fmt(incoming.contractDocuments, 0),
    tariffs: fmt(current.tariffs, 0), newTariffs: fmt(incoming.tariffs, 0),
  });
}

export function BackupPanel({ onRestored, canAdminister = false }) {
  const t = useT();
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [encryptedFile, setEncryptedFile] = useState(null);
  const [preview, setPreview] = useState(null);
  const previewHeading = useRef(null);
  const fileInput = useRef(null);
  const passwordInput = useRef(null);

  useEffect(() => {
    if (preview) previewHeading.current?.focus();
  }, [preview]);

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
      await onRestored();
    } catch (err) {
      if (err.code === 'backup.previewChanged') setPreview(null);
      setError(errorText(err, t));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card panel settings-backup" aria-busy={busy}>
      <h2>{t('backup.title')}</h2>
      <BackupDownload busy={busy} setBusy={setBusy} />
      <div className="backup-row">
        <div>
          <h3>{t('settingsPage.restoreTitle')}</h3>
          <p className="muted">{t('settingsPage.restoreHint')}</p>
        </div>
        <button type="button" className="ghost" onClick={() => fileInput.current.click()} disabled={busy}>
          {t('backup.inspect')}
        </button>
        <input ref={fileInput} type="file" accept=".ucbackup,application/json,.json" onChange={choose} hidden />
      </div>
      {encryptedFile && <form className="form backup-password" onSubmit={unlock}>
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
      {preview && <section className="panel" aria-label={t('backup.preview')}>
        <h3 tabIndex={-1} ref={previewHeading}>{t('backup.preview')}</h3>
        <p>{preview.name}</p>
        <div className="banner" role="status">
          <strong>{restoreImpact(preview.counts, t)}</strong>
          <p>{t('backup.accessHint')}</p>
          {preview.counts.version < 5 && (preview.counts.current.contractDocuments > 0 || preview.counts.current.tariffs > 0) &&
            <p className="danger-text">{t('backup.legacyWarning')}</p>}
        </div>
        <BackupPreviewTable counts={preview.counts} t={t} />
        <p>{t('backup.recoveryHint')}</p>
        <div className="inline">
          <button type="button" className="primary" onClick={replace} disabled={busy}>{t('backup.restore')}</button>
          <button type="button" className="ghost" onClick={() => setPreview(null)} disabled={busy}>{t('common.cancel')}</button>
        </div>
      </section>}
      {error && <div className="banner error" role="alert">{error}</div>}
      <BackupDownload recovery busy={busy} setBusy={setBusy} />
      {canAdminister ? <B2Backups busy={busy} setBusy={setBusy} onInspect={inspectRemote} /> :
        <p className="muted small">{t('b2.setup')}</p>}
    </section>
  );
}

function BackupPreviewTable({ counts, t }) {
  const records = Object.entries(counts.incoming).map(([key, incoming]) => ({
    key, label: t(`backup.count.${key}`), current: counts.current[key], incoming,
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
