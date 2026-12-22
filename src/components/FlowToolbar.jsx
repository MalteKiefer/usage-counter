import { useEffect, useRef, useState } from 'react';
import { useT } from '../i18n.js';
import { formatLocale } from '../lib/format.js';
import { KWH_KINDS } from '../lib/meters.js';
import { HEAT_KINDS, ELECTRIC_KINDS } from '../lib/energyFlow.js';
import Icon from './Icon.jsx';

const deviceIcons = {
  water: 'Droplet', gas: 'Flame', power: 'Zap', oil: 'Cylinder', pellets: 'TreePine', firewood: 'Logs',
  heatpump: 'Fan', heat_output: 'Waves', solarthermal: 'Thermometer', pv: 'Sun', feedin: 'ArrowUpRight',
};

function Picker({ label, icon, options, selected, onChoose, quiet }) {
  const panel = useRef(null);
  const trigger = useRef(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const close = (e) => { if (!panel.current?.contains(e.target)) setOpen(false); };
    document.addEventListener('pointerdown', close);
    document.addEventListener('focusin', close);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('focusin', close);
    };
  }, [open]);
  function keydown(event) {
    if (event.key === 'Escape' && open) {
      setOpen(false);
      trigger.current.focus();
    } else if (['ArrowDown', 'ArrowUp'].includes(event.key)) {
      event.preventDefault();
      if (!open) { setOpen(true); return; }
      const items = [...panel.current.querySelectorAll('.flow-menu button')];
      const index = items.indexOf(document.activeElement);
      const next = index < 0 && event.key === 'ArrowUp' ? items.length - 1
        : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items[next]?.focus();
    }
  }
  return <div ref={panel} className="flow-picker" onKeyDown={keydown}>
    <button type="button" className={quiet ? 'flow-link' : 'flow-switch'} ref={trigger}
      aria-expanded={open} onClick={() => setOpen(!open)}>
      {icon && <Icon name={icon} size={18} />}<span>{label}</span><Icon name="ChevronDown" size={15} />
    </button>
    {open && <div className="flow-menu" role="group" aria-label={label}>
      {options.map((item) => <button key={item.id} type="button" aria-current={item.id === selected ? 'true' : undefined}
        onClick={() => { setOpen(false); trigger.current.focus(); onChoose(item); }}>
        <Icon name={item.icon} size={17} /><span>{item.label}</span>
        {selected === item.id && <Icon name="Check" />}
      </button>)}
    </div>}
  </div>;
}

export function MonthPicker({ months, range, ranges, onRange }) {
  const t = useT();
  const values = [...new Set([...months, ...(range.month ? [range.month] : [])])].sort();
  const index = values.indexOf(range.month);
  const date = new Intl.DateTimeFormat(formatLocale(), { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const choose = (month) => onRange(ranges.find((item) => item.label === month) ?? { month, days: null });
  return <div className="flow-month">
    <button type="button" aria-label={t('flow.prevMonth')} disabled={!values.length || index === 0}
      onClick={() => choose(index < 0 ? values.at(-1) : values[index - 1])}><Icon name="ChevronLeft" /></button>
    <label>
      <Icon name="CalendarDays" size={17} />
      <select aria-label={t('app.period')} value={range.month || range.label} onChange={(e) => choose(e.target.value)}>
        {ranges.map((item) => <option key={item.label} value={item.label}>{t(item.label)}</option>)}
        {!!values.length && <optgroup label={t('house.month')}>
          {values.toReversed().map((value) => <option key={value} value={value}>{date.format(new Date(value + '-01'))}</option>)}
        </optgroup>}
      </select>
    </label>
    <button type="button" aria-label={t('flow.nextMonth')} disabled={index < 0 || index === values.length - 1}
      onClick={() => choose(values[index + 1])}><Icon name="ChevronRight" /></button>
  </div>;
}

export default function FlowToolbar({ meters, meter, flowView, onFlow, onSelectMeter, months, range, ranges, onRange, children }) {
  const t = useT();
  const has = (types) => meters.find((m) => types.includes(m.kind));
  const energy = has(KWH_KINDS.filter((k) => k !== 'power'));
  const grid = has(['power']) || energy;
  const items = meters.map((m) => ({ id: m.id, label: m.name, icon: deviceIcons[m.kind] }));
  const main = energy && { id: 'energy', icon: 'Network', label: t('flow.energy'), meter: grid };
  const views = [
    { id: 'electricity', icon: 'Zap', label: t('kind.power'), meter: has(ELECTRIC_KINDS) },
    { id: 'heat', icon: 'Waves', label: t('flow.heat'), meter: has(HEAT_KINDS) },
    { id: 'water', icon: 'Droplet', label: t('kind.water'), meter: meters.find((m) => m.kind === 'water' && !m.sub_of) },
  ].filter((v) => v.meter);
  const choices = main ? [main, ...views, ...items] : items;
  const selected =
    (flowView ? choices.find((item) => item.id === flowView) ?? main : items.find((item) => item.id === meter.id)) ??
    choices[0];
  function choose(item) {
    if (typeof item.id === 'number') onSelectMeter(item.id);
    else if (item.id === 'water' || !energy) onSelectMeter(item.meter.id);
    else onFlow(item.id, item.meter.id);
  }
  return <header className="flow-tools">
    <div className="flow-selectors">
      <Picker label={selected.label} icon={selected.icon} selected={flowView || meter.id} options={choices} onChoose={choose} />
      {views.map((view) => <button key={view.id} type="button" className="flow-link quick-view"
        aria-pressed={flowView ? flowView === view.id : view.meter.kind === meter.kind}
        onClick={() => choose(view)}>{view.label}</button>)}
      {items.length > 1 && <Picker quiet label={t('flow.more')} selected={flowView ? null : meter.id} options={items} onChoose={choose} />}
    </div>
    <div className="flow-actions">
      <MonthPicker {...{ months, range, ranges, onRange }} />
      {children}
    </div>
  </header>;
}
