import { useMemo, useState } from 'react';
import { useT } from '../i18n.js';
import { fmt, fmtDateTime } from '../lib/format.js';
import { medium } from '../lib/house.js';
import { unitsFor } from '../lib/units.js';
import Icon from './Icon.jsx';
import { MeterPanel, ObjectPanel } from './Panels.jsx';
import { useSettingsDetail } from './SettingsDetail.jsx';
import './MeterSettings.css';

const icons = {
  water: 'Droplet', garden: 'Sprout', power: 'Zap', oil: 'Flame',
  heatpump: 'Fan', heat_output: 'Waves', pv: 'Sun', feedin: 'ArrowUpRight', solarthermal: 'Thermometer',
  gas: 'Flame', lpg: 'Cylinder', pellets: 'TreePine', firewood: 'Logs',
};

export function MeterTile({ meter }) {
  const type = medium(meter);
  return <span className="settings-tile" data-kind={type}><Icon name={icons[type]} /></span>;
}

function ObjectSettings({ object, objects, meters, canManage, canCreateObject, onSelectObject, onSection, onSaveObject, onDeleteObject }) {
  const t = useT();
  const [detail, setDetail] = useState(null);
  const close = () => setDetail(null);
  const editing = detail === 'edit' && canManage;
  const creating = detail === 'new' && canCreateObject;
  useSettingsDetail(editing ? t('object.edit') : creating ? t('object.new') : null, close);

  if (editing || creating) return (
    <ObjectPanel object={editing ? object : null} onSave={onSaveObject}
      onDelete={canCreateObject ? onDeleteObject : undefined} onClose={close} />
  );

  return (
    <section className="settings-directory">
      <div className="settings-heading">
        <h3>{t('object.mine')}</h3>
        {canCreateObject && <button className="ghost" type="button" onClick={() => setDetail('new')}>
          <Icon name="Plus" size={14} />{t('object.new')}
        </button>}
      </div>
      {(objects ?? [object]).map((item) => {
        const current = item.id === object.id;
        return (
          <button key={item.id} type="button" className="settings-row directory-row" aria-current={current || undefined}
            onClick={() => {
              if (!current) onSelectObject(item.id);
              else if (canManage) setDetail('edit');
              else onSection('meters');
            }}>
            <span className="settings-tile"><Icon name="House" /></span>
            <span className="directory-label">{item.name}<small>{item.time_zone}</small></span>
            <span className="directory-value">{current
              ? canManage ? t('meter.edit') : t('nav.meters')
              : t('object.switch')}</span>
            <Icon name="ChevronRight" size={15} />
          </button>
        );
      })}
      <div className="settings-row directory-footer">
        <span>{object.name}</span>
        <button type="button" className="settings-link" onClick={() => onSection('meters')}>
          {meters?.length ? t(meters.length === 1 ? 'object.oneMeter' : 'object.seeMeters', { count: meters.length })
            : t(canManage && meters ? 'meter.add' : 'nav.meters')}
        </button>
      </div>
    </section>
  );
}

function counterValue(meter, reading, t) {
  const { unit } = unitsFor(meter.kind, t);
  return fmt(reading.meter, 3, meter.kind === 'water' ? 3 : 0) + '\u00a0' + unit;
}

function MeterRow({ meter, reading, timeZone, parentName, onEdit }) {
  const t = useT();
  const Row = onEdit ? 'button' : 'div';
  const type = medium(meter);
  const caption = meter.serial || t(type === 'water' ? 'house.water0' : `house.${type}`);
  return (
    <Row className="settings-row directory-row" type={onEdit ? 'button' : undefined}
      onClick={onEdit && (() => onEdit(meter.id))}>
      <MeterTile meter={meter} />
      <span className="directory-label">
        {meter.name}
        {caption !== meter.name && <small>{caption}</small>}
        {parentName && <span className="visually-hidden">{t('house.main')} {parentName}</span>}
      </span>
      {reading && <span className="directory-value" title={fmtDateTime(reading.read_at, timeZone)}>
        <span className="visually-hidden">{t('overview.lastReading')} </span>
        {counterValue(meter, reading, t)}
      </span>}
      {onEdit && <Icon name="ChevronRight" size={15} />}
    </Row>
  );
}

function MeterDirectory({
  object, meters, readings, onAddMeter, onUpdateMeter, onDeleteMeter, onImport,
  canManage, canRecord, startWithMeterForm, onFirstMeterAdded,
}) {
  const t = useT();
  const [detail, setDetail] = useState(() => startWithMeterForm && !meters.length ? 'new' : null);
  const [firstId, setFirstId] = useState(null);
  const first = meters.find((m) => m.id === firstId);
  const editing = canManage && meters.find((m) => m.id === detail);
  const creating = canManage && detail === 'new';
  const close = () => setDetail(null);
  useSettingsDetail(editing ? t('meter.editTitle') : creating ? t('meter.add') : null, close);

  // The readings endpoint returns all meters in chronological order.
  const latest = useMemo(() => {
    const byId = new Map();
    for (const reading of readings ?? []) byId.set(reading.meter_id, reading);
    return byId;
  }, [readings]);
  const reading = editing && latest.get(editing.id);

  async function save(values) {
    if (editing) return onUpdateMeter(editing.id, values);
    const created = await onAddMeter(values);
    if (!meters.length) setFirstId(created.id);
  }

  if (creating || editing) return (
    <MeterPanel meter={editing} meters={meters} onSave={save} onDelete={onDeleteMeter} onClose={close}>
      {reading && <div className="settings-row">
        {t('overview.lastReading')}
        <span>{counterValue(editing, reading, t)}<small>{fmtDateTime(reading.read_at, object.time_zone)}</small></span>
      </div>}
    </MeterPanel>
  );

  const gardens = new Map();
  for (const child of meters) {
    if (child.sub_of == null) continue;
    if (!gardens.has(child.sub_of)) gardens.set(child.sub_of, []);
    gardens.get(child.sub_of).push(child);
  }
  const row = (meter, parentName) => <MeterRow meter={meter} reading={latest.get(meter.id)} timeZone={object.time_zone}
    parentName={parentName} onEdit={canManage ? setDetail : undefined} />;
  return (
    <section className="settings-directory">
      <div className="settings-heading">
        <h3>{object.name}</h3>
        {canManage && <button type="button" className="primary" onClick={() => setDetail('new')}>
          <Icon name="Plus" size={14} />{t('meter.add')}
        </button>}
      </div>
      {first && onFirstMeterAdded && <div className="settings-row directory-next">
        <span role="status">{t('settingsPage.firstMeterAdded', { name: first.name })}</span>
        <button type="button" className="settings-link" onClick={() => onFirstMeterAdded(first)}>{t('overview.addFirst')}</button>
      </div>}
      {!meters.length && <p className="muted">{t(canManage ? 'app.addMeterHint' : 'app.askForMeter')}</p>}
      <ul>
        {meters.filter((m) => m.sub_of == null).map((meter) => (
          <li key={meter.id}>
            {row(meter)}
            {gardens.has(meter.id) && <ul className="directory-children">
              {gardens.get(meter.id).map((child) => <li key={child.id}>{row(child, meter.name)}</li>)}
            </ul>}
          </li>
        ))}
      </ul>
      {onImport && <div className="settings-row directory-footer">
        <span>{t(canRecord ? 'meter.importReadings' : 'csv.title')}</span>
        <button type="button" className="settings-link" onClick={onImport}>{t(canRecord ? 'meter.csv' : 'csv.export')}</button>
      </div>}
    </section>
  );
}

export default function MeterSettings(props) {
  const t = useT();
  if (!props.object) return props.canCreateObject ? (
    <section className="settings-directory">
      <h3 className="settings-heading">{t('object.new')}</h3>
      <p className="muted">{t('app.addPropertyHint')}</p>
      <ObjectPanel onSave={async (values) => {
        await props.onSaveObject(values, null);
        props.onSection('meters');
      }} />
    </section>
  ) : <p className="muted">{t('app.askForAccess')}</p>;

  if (props.section === 'objects') return <ObjectSettings {...props} />;
  if (!props.meters) return <p className="muted" role="status">{t('app.loading')}</p>;
  return <MeterDirectory {...props} />;
}
