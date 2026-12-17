import { useId, useMemo, useState } from 'react';
import { useT } from '../i18n.js';
import { fmt, fmtDateTime, formatDecimalInput, formatWaterInput, parseQuantity, parseWaterReading } from '../lib/format.js';
import { unitsFor } from '../lib/units.js';
import QuantityField from './QuantityField.jsx';
import { possibleWaterScale } from '../lib/water.js';
import { confirm } from './ConfirmDialog.jsx';
import { SortHeader, TableTools, useDataTable } from './DataTable.jsx';
import { useSubmit } from '../lib/useSubmit.js';
import Modal from './Modal.jsx';

const PAGE_SIZE = 20;

export default function Ledger({ tabs, onDelete, onCorrectReading, headingId, timeZone }) {
  const t = useT();
  const ownHeadingId = useId();
  const [active, setActive] = useState(tabs[0].id);
  const tab = tabs.find((item) => item.id === active) ?? tabs[0];
  return (
    <section className="card ledger" aria-labelledby={headingId ?? ownHeadingId}>
      {(!headingId || tabs.length > 1) && (
        <div className="ledger-head">
          {!headingId && <h2 id={ownHeadingId}>{t('ledger.title')}</h2>}
          {tabs.length > 1 && (
            <div className="tabs" role="group" aria-label={t('surface.historyType')}>
              {tabs.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={tab.id === item.id}
                  className={tab.id === item.id ? 'active' : ''}
                  onClick={() => setActive(item.id)}
                >
                  {item.label} <span>{fmt(item.rows.length, 0)}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {tab.rows.length === 0
        ? <p className="muted ledger-empty">{t('common.nodata')}</p>
        : <LedgerTable key={tab.id} tab={tab} onDelete={onDelete} onCorrectReading={onCorrectReading} timeZone={timeZone} t={t} />}
    </section>
  );
}

function LedgerTable({ tab, onDelete, onCorrectReading, timeZone, t }) {
  const [page, setPage] = useState(0);
  const [editing, setEditing] = useState(null);
  const canCorrect = tab.endpoint === 'readings' && Boolean(onCorrectReading);
  const showActions = canCorrect || Boolean(onDelete);
  const summaryKey = tab.endpoint === 'readings' ? 'meter' : tab.endpoint === 'refills' ? 'amount' : 'level';
  const columns = useMemo(() => tab.columns.map((column) => ({
    ...column,
    label: t(column.label),
    text: (row) => (column.text ?? column.render)(row, t),
  })), [tab.columns, t]);
  const summaryColumn = columns.find((column) => column.key === summaryKey);
  const extraColumn = columns.find((column) => column.key === 'usage' || column.key === 'price');
  const detailColumns = columns.filter((column) => column.key !== 'date' && column !== summaryColumn);
  const table = useDataTable(tab.rows, columns, {
    initialSort: { key: 'date', direction: 'desc' },
    onChange: () => setPage(0),
  });
  const pages = Math.ceil(table.rows.length / PAGE_SIZE);
  const currentPage = Math.max(0, Math.min(page, pages - 1));
  const start = currentPage * PAGE_SIZE;
  const rows = table.rows.slice(start, start + PAGE_SIZE);

  return (
    <>
      <TableTools table={table} mobileSort />
      {rows.length === 0 && <p className="muted ledger-empty" role="status">{t('table.noResults')}</p>}
      <div className="table-wrap ledger-table" role="region" aria-label={tab.label} tabIndex={0}>
        <table aria-label={tab.label}>
          <thead>
            <tr>
              {columns.map((column) => (
                <SortHeader key={column.key} table={table} column={column} className={column.num ? 'num' : undefined} />
              ))}
              {showActions && <th scope="col" className="ledger-action">{t('surface.actions')}</th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const date = row.read_at ?? row.filled_at;
              return (
                <tr key={row.id}>
                  {columns.map((column) => (
                    <td key={column.key} className={column.num ? 'num' : column.muted ? 'muted ledger-note' : undefined}>
                      {column.key === 'date'
                        ? <time dateTime={date}>{column.render(row, t)}</time>
                        : column.render(row, t)}
                    </td>
                  ))}
                  {showActions && <td className="ledger-action">
                    <EntryActions
                      row={row}
                      date={fmtDateTime(date, timeZone)}
                      onEdit={canCorrect ? setEditing : undefined}
                      onDelete={onDelete && (() => onDelete(tab.endpoint, row.id))}
                      t={t}
                    />
                  </td>}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className={extraColumn ? 'ledger-cards has-extra' : 'ledger-cards'}>
        {rows.length > 0 && <div className="ledger-card-head" aria-hidden="true">
          <span>{t('col.date')}</span>
          <span>{summaryColumn.label}</span>
          {extraColumn && <span className="ledger-extra">{extraColumn.label}</span>}
        </div>}
        {rows.map((row) => {
          const date = row.read_at ?? row.filled_at;
          const timestamp = fmtDateTime(date, timeZone);
          return (
            <details key={row.id} className="ledger-card">
              <summary>
                <time dateTime={date}>{timestamp}</time>
                <strong><span className="visually-hidden">{summaryColumn.label} </span>{summaryColumn.render(row, t)}</strong>
                {extraColumn && <span className="ledger-extra">
                  <span className="visually-hidden">{extraColumn.label} </span>{extraColumn.render(row, t)}
                </span>}
              </summary>
              <dl className="ledger-card-values">
                {detailColumns.map((column) => (
                  <div key={column.key} className={column === extraColumn ? 'ledger-extra-detail' : undefined}>
                    <dt>{column.label}</dt><dd>{column.render(row, t) || '—'}</dd>
                  </div>
                ))}
              </dl>
              {showActions && <EntryActions
                row={row}
                date={timestamp}
                onEdit={canCorrect ? setEditing : undefined}
                onDelete={onDelete && (() => onDelete(tab.endpoint, row.id))}
                t={t}
              />}
            </details>
          );
        })}
      </div>
      {editing && <CorrectReading
        row={editing}
        date={fmtDateTime(editing.read_at, timeZone)}
        onClose={() => setEditing(null)}
        onSave={(payload) => onCorrectReading(editing.id, payload)}
        t={t}
      />}
      {pages > 1 && (
        <div className="ledger-pagination">
          <button type="button" className="ghost" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>
            {t('table.previousPage')}
          </button>
          <span className="muted small" role="status">{t('surface.page', { page: currentPage + 1, pages })}</span>
          <button type="button" className="ghost" disabled={currentPage === pages - 1} onClick={() => setPage(currentPage + 1)}>
            {t('table.nextPage')}
          </button>
        </div>
      )}
    </>
  );
}


function EntryActions({ row, date, onEdit, onDelete, t }) {
  return (
    <div className="ledger-entry-actions">
      {onEdit && <button type="button" className="ghost" aria-label={t('ledger.correctAt', { date })} onClick={() => onEdit(row)}>
        {t('meter.edit')}
      </button>}
      {onDelete && <button type="button" className="ledger-delete" aria-label={t('surface.deleteEntry', { date })} onClick={onDelete}>
        {t('common.delete')}
      </button>}
    </div>
  );
}

function CorrectReading({ row, date, onClose, onSave, t }) {
  const water = row.kind === 'water';
  const initialValue = formatDecimalInput(row.meter);
  const [value, setValue] = useState(initialValue);
  const [note, setNote] = useState(row.note ?? '');
  const { error, saving, submit, fail } = useSubmit(onSave, onClose);
  const title = t('ledger.correct');

  async function save(event) {
    event.preventDefault();
    const values = {};
    if (value !== initialValue) {
      const meter = water ? parseWaterReading(value) : parseQuantity(value);
      if (!Number.isFinite(meter) || meter < 0) {
        fail(t('form.invalidNumber'));
        return;
      }
      const alternative = water ? possibleWaterScale(meter, row.meter) : null;
      if (alternative != null && !(await confirm(t('form.waterCheck', {
        entered: formatWaterInput(meter), alternative: formatWaterInput(alternative),
      }), {
        title: t('form.waterConfirmTitle'),
        confirmLabel: t('form.waterConfirmKeep'),
      }))) return;
      values.meter = meter;
      values.expectedMeter = row.meter;
    }
    if (note !== (row.note ?? '')) {
      values.note = note;
      values.expectedNote = row.note ?? '';
    }
    if (!Object.keys(values).length) return onClose();
    submit(values);
  }

  return (
    <Modal title={title} onClose={() => { if (!saving) onClose(); }}>
      <h2>{title}</h2>
      <p className="muted">{t('ledger.correctionDate', { date })}</p>
      <form className="form" onSubmit={save} aria-busy={saving}>
        <QuantityField label={t('col.meter')} unit={unitsFor(row.kind, t).unit} value={value} onChange={setValue}
          water={water} disabled={saving} required>
          {water && <small className="muted">{t('form.waterDecimals')}</small>}
          {water && value !== initialValue && Number.isFinite(parseWaterReading(value)) &&
            <small className="muted">{t('form.waterWillSave', { value: formatWaterInput(parseWaterReading(value)) })}</small>}
        </QuantityField>
        <label>{t('form.note')}
          <input type="text" maxLength={200} value={note} onChange={(event) => setNote(event.target.value)} disabled={saving} />
        </label>
        {error && <p className="banner error" role="alert">{error}</p>}
        <div className="modal-actions">
          <button type="button" className="ghost" onClick={onClose} disabled={saving}>{t('common.cancel')}</button>
          <button type="submit" className="primary" disabled={saving}>{t(saving ? 'common.saving' : 'common.save')}</button>
        </div>
      </form>
    </Modal>
  );
}
