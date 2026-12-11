import { useState } from 'react';
import { useT } from '../i18n.js';

// Tabs only when there is more than one entry form.
export default function EntryCard({ tabs }) {
  const t = useT();
  const [active, setActive] = useState(tabs[0].id);
  const current = tabs.find((t) => t.id === active) ?? tabs[0];
  return (
    <section className="card entry">
      <h2>{t(tabs.length > 1 ? 'overview.addEntry' : 'overview.addReading')}</h2>
      {tabs.length > 1 && (
        <div className="tabs" role="tablist">
          {tabs.map((t) => (
            <button
              key={t.id}
              role="tab"
              aria-selected={current.id === t.id}
              className={current.id === t.id ? 'active' : ''}
              onClick={() => setActive(t.id)}
            >
              {t.label}
            </button>
          ))}
        </div>
      )}
      {current.node}
    </section>
  );
}
