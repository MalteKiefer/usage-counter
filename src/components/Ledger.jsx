import { useId, useState } from 'react';
import { useT } from '../i18n.js';
import { fmt, fmtDateTime } from '../lib/format.js';

const PAGE_SIZE = 20;

// Entries arrive oldest first. Show the newest page without reversing the full history.
export default function Ledger({ tabs, onDelete, headingId }) {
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
                  {item.label} ({fmt(item.rows.length, 0)})
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {tab.rows.length === 0
        ? <p className="muted ledger-empty">{t('common.nodata')}</p>
        : <LedgerTable key={tab.id} tab={tab} onDelete={onDelete} t={t} />}
    </section>
  );
}

function LedgerTable({ tab, onDelete, t }) {
  const [page, setPage] = useState(0);
  const pages = Math.ceil(tab.rows.length / PAGE_SIZE);
  const currentPage = Math.min(page, pages - 1);
  const end = tab.rows.length - currentPage * PAGE_SIZE;
  const rows = tab.rows.slice(Math.max(0, end - PAGE_SIZE), end).reverse();

  return (
    <>
      <div className="table-wrap ledger-table" role="region" aria-label={tab.label} tabIndex={0}>
        <table aria-label={tab.label}>
          <thead>
            <tr>
              {tab.columns.map((column) => (
                <th scope="col" key={column.key} className={column.num ? 'num' : undefined}>
                  {t(column.label)}
                </th>
              ))}
              <th scope="col" className="ledger-action">{t('surface.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const date = row.read_at ?? row.filled_at;
              return (
                <tr key={row.id}>
                  {tab.columns.map((column) => (
                    <td key={column.key} className={column.num ? 'num' : column.muted ? 'muted ledger-note' : undefined}>
                      {column.key === 'date'
                        ? <time dateTime={date}>{column.render(row, t)}</time>
                        : column.render(row, t)}
                    </td>
                  ))}
                  <td className="ledger-action">
                    <button
                      type="button"
                      className="ledger-delete"
                      aria-label={t('surface.deleteEntry', { date: fmtDateTime(date) })}
                      onClick={() => onDelete(tab.endpoint, row.id)}
                    >
                      {t('common.delete')}
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {pages > 1 && (
        <div className="ledger-pagination">
          <button type="button" className="ghost" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>
            {t('surface.newer')}
          </button>
          <span className="muted small" role="status">{t('surface.page', { page: currentPage + 1, pages })}</span>
          <button type="button" className="ghost" disabled={currentPage === pages - 1} onClick={() => setPage(currentPage + 1)}>
            {t('surface.older')}
          </button>
        </div>
      )}
    </>
  );
}
