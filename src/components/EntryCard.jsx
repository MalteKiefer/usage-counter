import { useState } from 'react';
import { useT } from '../i18n.js';

// Tabs only when there is more than one entry form.
export default function EntryCard({ tabs, meterName }) {
  const t = useT();
  const [active, setActive] = useState(tabs[0].id);
  const current = tabs.find((t) => t.id === active) ?? tabs[0];
  return (
    <section className="card entry">
      <header className="entry-heading">
        <span className="dashboard-context">{meterName}</span>
        <h2>{t(tabs.length > 1 ? 'overview.addEntry' : 'overview.addReading')}</h2>
      </header>
      {tabs.length > 1 && (
        <div className="tabs" role="group" aria-label={t('surface.entryType')}>
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              aria-pressed={current.id === tab.id}
              className={current.id === tab.id ? 'active' : ''}
              onClick={() => setActive(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>
      )}
      {current.node}
    </section>
  );
}
