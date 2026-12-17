import { useState } from 'react';
import { useT } from '../i18n.js';
import { fmt, fmtDateTime } from '../lib/format.js';
import EnergyScene from './EnergyScene.jsx';
import LegacyScene from './LegacyScene.jsx';
import { KWH_KINDS } from '../lib/meters.js';
import { medium } from '../lib/house.js';

// Horizontal label anchors in percent of each architectural drawing.
const anchors = {
  water0: [21], water1: [21, 60], water2: [21, 56, 80], water3: [21, 52, 72, 91],
  gas: [27], oil: [32], pellets: [18], firewood: [60], power: [29], lpg: [82],
};

export default function PlanHeader({ meter, meters, onSelectMeter, onDetail, branches, timeZone, stock, rate, houseRate, speed, paused, energy }) {
  const t = useT();
  const [expanded, setExpanded] = useState(meter.sub_of != null);
  if (meter.kind !== 'power' && KWH_KINDS.includes(meter.kind)) {
    return <EnergyScene meters={[meter]} values={energy ?? {}} speed={speed} paused={paused}
      onPick={() => onDetail(meter.id)} />;
  }
  const primary = meters.find((m) => m.id === meter.sub_of) ?? meter;
  const gardens = meters.filter((m) => m.sub_of === primary.id);
  const grouped = gardens.length > 3;
  const plan = primary.kind === 'water' ? 'water' + (grouped ? 1 : gardens.length) : medium(primary);
  const mainName = gardens.length ? t('house.main') : t('house.' + plan);
  const current = stock?.current;

  function marker(item, index) {
    const row = branches?.find((b) => b.meter.id === item.id);
    const name = index ? item.name : mainName;
    const text = row?.missing != null ? t('house.missing')
      : row?.amount != null ? fmt(row.amount, 3, 3) + ' m³'
      : !index && current ? fmt(current.level, stock.tankUnit === 'rm' ? 3 : primary.kind === 'pellets' ? 2 : 1) + ' ' + stock.tankUnit : null;
    return (
      <button key={item.id} type="button" className="map-label" title={name}
        aria-current={meter.id === item.id ? 'true' : undefined} style={{ '--anchor': anchors[plan][index] + '%' }}
        onClick={() => item.id === meter.id ? onDetail(item.id) : onSelectMeter(item.id)}>
        <span>{name}</span>{text && <strong>{text}</strong>}
      </button>
    );
  }

  return (
    <section className="house-map" aria-label={t('house.plan')}>
      <LegacyScene {...{ plan, rate, houseRate, speed, paused, branches }}
        fraction={current && stock.capacity ? Math.min(1, Math.max(0, current.level / stock.capacity)) : null} />
      <div className="map-controls" data-plan={plan}>
        {marker(primary, 0)}
        {plan === 'gas' && <button className="map-label" type="button" style={{ '--anchor': '44%' }}
          onClick={() => onDetail(primary.id)}>{t('house.boiler')}</button>}
        {grouped ? <button className="map-label" style={{ '--anchor': '60%' }} type="button"
          aria-current={meter.sub_of != null ? 'true' : undefined} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {t('stat.garden')} ({gardens.length})
        </button> : gardens.map((garden, i) => marker(garden, i + 1))}
        <button type="button" className="map-open" onClick={() => onDetail(meter.id)}>{t('house.open')}</button>
      </div>
      {grouped && expanded && (
        <ul className="branch-list">
          {gardens.map((item) => {
            const row = branches?.find((branch) => branch.meter.id === item.id);
            return <li key={item.id}>
              <button type="button" aria-current={meter.id === item.id ? 'true' : undefined} onClick={() => onSelectMeter(item.id)}>{item.name}</button>
              {row?.amount != null && <span>{fmt(row.amount, 3, 3)} m³</span>}
              {row?.missing != null && <span>{t('house.missing')} {fmtDateTime(new Date(row.missing).toISOString().slice(0, 16) + (timeZone ? 'Z' : ''), timeZone)}</span>}
              <button type="button" onClick={() => onDetail(item.id)}>{t('house.open')}</button>
            </li>;
          })}
        </ul>
      )}
    </section>
  );
}
