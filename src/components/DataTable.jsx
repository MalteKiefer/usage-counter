import { useId, useMemo, useState } from 'react';
import { useT } from '../i18n.js';
import { fmt, formatLocale } from '../lib/format.js';
import { prepareTableRows } from '../lib/tableRows.js';
import './DataTable.css';

export function useDataTable(rows, columns, { initialSort = null, onChange } = {}) {
  const [sort, setSort] = useState(initialSort);
  const [filters, setFilters] = useState({});
  const locale = formatLocale();
  const result = useMemo(() => prepareTableRows(rows, columns, { filters, sort, locale }), [rows, columns, filters, sort, locale]);

  function changeSort(next) {
    setSort(next);
    onChange?.();
  }

  return {
    columns, rows: result, total: rows.length, sort, filters,
    setSort: changeSort,
    toggleSort(key) {
      changeSort({ key, direction: sort?.key === key && sort.direction === 'asc' ? 'desc' : 'asc' });
    },
    setFilter(key, value) {
      setFilters((current) => ({ ...current, [key]: value }));
      onChange?.();
    },
    clearFilters() {
      setFilters({});
      onChange?.();
    },
  };
}

export function SortHeader({ table, column, className }) {
  const t = useT();
  const direction = table.sort?.key === column.key ? table.sort.direction : null;
  return (
    <th scope="col" className={className} aria-sort={direction === 'asc' ? 'ascending' : direction === 'desc' ? 'descending' : undefined}>
      <button type="button" className="table-sort-header" onClick={() => table.toggleSort(column.key)}
        aria-label={t('table.sortBy', { column: column.label })}>
        {column.label}
        <span className="table-sort-indicator" aria-hidden="true">{direction === 'asc' ? '↑' : direction === 'desc' ? '↓' : '↕'}</span>
      </button>
    </th>
  );
}

export function TableTools({ table, mobileSort = false }) {
  const t = useT();
  const sortId = useId();
  const filterCount = table.columns.filter(({ key }) => table.filters[key]?.trim()).length;
  return (
    <div className="table-tools">
      <details>
        <summary>
          <span className="table-filter-label">{t('table.filters')}</span>
          {mobileSort && <span className="table-sort-label">{t('table.sortAndFilter')}</span>}
          {filterCount > 0 && ` (${fmt(filterCount, 0)})`}
        </summary>
        {mobileSort && <div className="table-mobile-sort">
          <label htmlFor={sortId}>{t('table.sort')}</label>
          <select id={sortId} value={table.sort?.key ?? ''} onChange={(event) => table.setSort(event.target.value
            ? { key: event.target.value, direction: 'asc' } : null)}>
            <option value="">{t('table.originalOrder')}</option>
            {table.columns.map(({ key, label }) => <option key={key} value={key}>{label}</option>)}
          </select>
          <button type="button" className="ghost" disabled={!table.sort}
            aria-label={t('table.flipSort', { direction: t(table.sort?.direction === 'desc' ? 'table.descending' : 'table.ascending').toLowerCase() })}
            onClick={() => table.setSort({ ...table.sort, direction: table.sort.direction === 'asc' ? 'desc' : 'asc' })}>
            {t(table.sort?.direction === 'desc' ? 'table.descending' : 'table.ascending')}
          </button>
        </div>}
        <div className="table-filter-fields">
          {table.columns.map(({ key, label }) => (
            <label key={key}>
              {label}
              <input type="search" value={table.filters[key] ?? ''} autoComplete="off"
                onChange={(event) => table.setFilter(key, event.target.value)} />
            </label>
          ))}
        </div>
      </details>
      {filterCount > 0 && <div className="table-filter-status">
        <span role="status">{t('table.matchCount', { count: fmt(table.rows.length, 0), total: fmt(table.total, 0) })}</span>
        <button type="button" className="ghost" onClick={table.clearFilters}>{t('table.clearFilters')}</button>
      </div>}
    </div>
  );
}
