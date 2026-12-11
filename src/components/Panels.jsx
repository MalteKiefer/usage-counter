import { useId, useRef, useState } from 'react';
import { useT } from '../i18n.js';
import { fmt, nowLocalInput, parseNumber } from '../lib/format.js';
import { tankUnitLabel } from '../lib/units.js';
import { DEFAULT_LPG_DENSITY, METER_KINDS, SERIAL_KINDS, TANK_KINDS } from '../lib/meters.js';
import { errorText, fetchBackup, previewBackup, restoreBackup } from '../api.js';
import { confirm } from './ConfirmDialog.jsx';
import { SortHeader, TableTools, useDataTable } from './DataTable.jsx';

// Create a new object, or edit the selected one.
export function ObjectPanel({ object, onSave, onDelete, onClose, showHeading = true }) {
  const t = useT();
  const [name, setName] = useState(object?.name ?? '');
  const zoneList = useId();
  const [timeZone, setTimeZone] = useState(() => object?.time_zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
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
    if (!busy) void save(() => onSave({ name, time_zone: timeZone }, object?.id ?? null));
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
          <input type="text" maxLength={100} value={name} onChange={(e) => setName(e.target.value)} required />
        </label>
        <label>
          {t('object.timeZone')}
          <input value={timeZone} onChange={(event) => setTimeZone(event.target.value)}
            list={object?.time_zone ? undefined : zoneList} readOnly={Boolean(object?.time_zone)} required />
          {!object?.time_zone && <datalist id={zoneList}>
            <option value="UTC" />
            {Intl.supportedValuesOf('timeZone').map((zone) => <option key={zone} value={zone} />)}
          </datalist>}
          <span className="muted small">{t('object.timeZoneHint')}</span>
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
const tankValue = (text) => (text === '' ? null : parseNumber(text));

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

  async function submit(e) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const size = TANK_KINDS.includes(kind) ? tankValue(tankSize) : null;
      const lpgDensity = kind === 'gas' ? tankValue(density) : null;
      if (Number.isNaN(size) || Number.isNaN(lpgDensity)) throw new Error(t('form.invalidNumber'));
      await onAdd({
        kind,
        name,
        serial: SERIAL_KINDS.includes(kind) ? serial : null,
        tank_size: size,
        tank_unit: kind === 'gas' ? tankUnit : 'l',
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
      tank: meter.tank_size ?? '',
      unit: meter.tank_unit ?? 'l',
      density: meter.tank_density ?? '',
    });
  }

  async function saveEdit(e) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const body = { name: editing.name, serial: editing.serial };
      if (TANK_KINDS.includes(editing.kind)) {
        body.tank_size = tankValue(String(editing.tank));
        body.tank_unit = editing.kind === 'gas' ? editing.unit : 'l';
      }
      if (editing.kind === 'gas') body.tank_density = tankValue(String(editing.density));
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
      <h2>{t('meter.manage')}</h2>
      <ul className="meter-list">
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
                    <label>
                      {t('object.tankSize')} ({tankUnitLabel(editing.unit)})
                      <input
                        type="text"
                        placeholder={t('meter.tankHint')}
                        value={editing.tank}
                        onChange={(e) => setEditing({ ...editing, tank: e.target.value })}
                      />
                    </label>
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
                {onUpdate && <button className="ghost" onClick={() => startEdit(m)} disabled={busy}>{t('meter.edit')}</button>}
                {onDelete && <button className="icon danger" title={t('common.delete')} aria-label={t('common.delete')} onClick={() => remove(m)} disabled={busy}>
                  ✕
                </button>}
              </span>}
            </li>
          ),
        )}
      </ul>
      {onAdd && <form className="form" onSubmit={submit}>
        <div className="grid-2">
          <label>
            {t('meter.kind')}
            <select value={kind} onChange={(e) => setKind(e.target.value)}>
              {METER_KINDS.map((kindOption) => (
                <option key={kindOption} value={kindOption}>{t(`kind.${kindOption}`)}</option>
              ))}
            </select>
          </label>
          <label>
            {t('meter.name')}
            <input type="text" maxLength={100} value={name} onChange={(e) => setName(e.target.value)} required />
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
          <label>
            {t('object.tankSize')} ({tankUnitLabel(kind === 'gas' ? tankUnit : 'l')})
            <input
              type="text"
              placeholder={t('meter.tankHint')}
              value={tankSize}
              onChange={(e) => setTankSize(e.target.value)}
            />
          </label>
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

export function BackupPanel({ onRestored }) {
  const t = useT();
  const [error, setError] = useState(null);
  const [restoring, setRestoring] = useState(false);
  const [preview, setPreview] = useState(null);
  const fileInput = useRef(null);

  async function download(recovery = false) {
    setError(null);
    try {
      const blob = await fetchBackup(recovery);
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `usage-counter-${recovery ? 'recovery' : 'backup'}-${nowLocalInput().slice(0, 10)}.json`;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      setError(errorText(err, t));
    }
  }

  async function inspect(event) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setError(null);
    setPreview(null);
    setRestoring(true);
    try {
      if (file.size > 100 * 1024 * 1024) throw new Error(t('backup.localLimit'));
      const text = await file.text();
      setPreview({ name: file.name, text, counts: await previewBackup(text) });
    } catch (err) {
      setError(errorText(err, t));
    } finally {
      setRestoring(false);
    }
  }

  async function replace() {
    if (!(await confirm(t('backup.restoreConfirm'), {
      title: t('settingsPage.restoreTitle'),
      confirmLabel: t('backup.restore'),
      destructive: true,
    }))) return;
    setRestoring(true);
    setError(null);
    try {
      await restoreBackup(preview.text);
      await onRestored();
    } catch (err) {
      setError(errorText(err, t));
    } finally {
      setRestoring(false);
    }
  }

  return (
    <section className="card panel settings-backup" aria-busy={restoring}>
      <h2>{t('backup.title')}</h2>
      <div className="backup-row">
        <div>
          <h3>{t('settingsPage.exportTitle')}</h3>
          <p className="muted">{t('backup.hint')}</p>
        </div>
        <button type="button" className="primary" onClick={() => download()} disabled={restoring}>{t('backup.download')}</button>
      </div>
      <div className="backup-row">
        <div>
          <h3>{t('settingsPage.restoreTitle')}</h3>
          <p className="muted">{t('settingsPage.restoreHint')}</p>
        </div>
        <button type="button" className="ghost" onClick={() => fileInput.current.click()} disabled={restoring}>
          {t(restoring ? 'settingsPage.restoring' : 'backup.inspect')}
        </button>
        <input ref={fileInput} type="file" accept="application/json,.json" onChange={inspect} hidden />
      </div>
      {preview && <section className="panel" aria-label={t('backup.preview')}>
        <h3>{t('backup.preview')}</h3>
        <p>{preview.name}</p>
        <BackupPreviewTable counts={preview.counts} t={t} />
        <p>{t('backup.recoveryHint')}</p>
        <div className="inline">
          <button type="button" className="primary" onClick={replace} disabled={restoring}>{t('backup.restore')}</button>
          <button type="button" className="ghost" onClick={() => setPreview(null)} disabled={restoring}>{t('common.cancel')}</button>
        </div>
      </section>}
      <div className="backup-row">
        <div><h3>{t('backup.recoveryTitle')}</h3><p className="muted">{t('backup.recoveryHint')}</p></div>
        <button type="button" className="ghost" onClick={() => download(true)} disabled={restoring}>{t('backup.recoveryDownload')}</button>
      </div>
      {error && <div className="banner error" role="alert">{error}</div>}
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
