import { useT } from '../i18n.js';
import { fmt, fmtMoney } from '../lib/format.js';
import Icon from './Icon.jsx';

const kWh = (value) => value == null ? '—' : fmt(value, 2) + ' kWh';
const money = (value) => value == null ? '—' : fmtMoney(value, 'EUR');

function LineItem({ label, value, icon, onClick }) {
  const Tag = onClick ? 'button' : 'div';
  return <Tag type={onClick && 'button'} className={'balance-row' + (icon ? ' balance-total' : '')} onClick={onClick}>
    <span>{icon && <Icon name={icon} size={21} />}{label}</span>
    <strong>{value}</strong>
  </Tag>;
}

export default function EnergyBalance({ values, meters, flowView, onPick, canManage, onTariffs, caption }) {
  const t = useT();
  const exists = (kind) => meters.some((meter) => meter.kind === kind);
  const hasPower = exists('power') || exists('pv') || exists('feedin');
  const hasHeat = exists('heat_output') || exists('solarthermal');
  const costs = [
    ['power', 'flow.cost', values.cost],
    ['feedin', 'energy.exportTitle', values.credit],
    ['pv', 'energy.pvTitle', values.pvValue],
    ['heatpump', 'flow.thermalCost', values.pumpCost],
    ['solarthermal', 'flow.thermalValue', values.thermalValue],
    ['heat_output', 'energy.yieldTitle', values.pumpHeatValue],
  ].find(([kind]) => exists(kind));
  const incomplete = exists('pv') !== exists('feedin');
  const row = (kind, label) => exists(kind) && <LineItem label={t(label)} value={kWh(values[kind])} onClick={() => onPick(kind)} />;
  return <section className="balance">
    <h1>{t(flowView === 'heat' ? 'flow.heatBalance' : flowView === 'electricity' ? 'flow.electricBalance' : 'flow.balance')}</h1>
    {caption && <p className="balance-caption">{caption}</p>}
    {hasPower && <div className="balance-block">
      {exists('power')
        ? <LineItem icon="Zap" label={t('flow.powerUse')} value={kWh(values.total)} />
        : exists('pv') && <LineItem icon="Sun" label={t('flow.generation')} value={kWh(values.pv)} onClick={() => onPick('pv')} />}
      {exists('pv') && exists('feedin') && <LineItem label={t('flow.own')} value={kWh(values.self)} onClick={() => onPick('pv')} />}
      {row('power', 'col.import')}
      {row('feedin', 'col.export')}
      {values.invalidSplit && <p className="field-error">{t('flow.invalidSplit')}</p>}
      {incomplete && <p className="balance-caption">{t('flow.missingExport')}</p>}
    </div>}
    {(hasHeat || exists('heatpump')) && <div className="balance-block heat-balance">
      {hasHeat && <LineItem icon="Waves" label={t('flow.heatYield')} value={kWh(values.heat)} />}
      {row('heat_output', 'flow.pump')}
      {row('solarthermal', 'kind.solarthermal')}
      {(!hasPower || !exists('heat_output')) && row('heatpump', 'house.heatpump')}
      {exists('heatpump') && exists('heat_output') && <details>
        <summary><span>{t('flow.efficiency')} <Icon name="Info" size={14} /></span>
          <strong>{values.efficiency == null ? '—' : fmt(values.efficiency, 2)}</strong></summary>
        <p>{t('flow.ratioInfo', { input: kWh(values.heatpump), output: kWh(values.heat_output) })}</p>
      </details>}
    </div>}
    {costs && <details className="balance-cost">
      <summary><span>{t(costs[1])}</span>
        <strong>{money(costs[2])}</strong><Icon name="ChevronDown" /></summary>
      {values.gridCost != null && <LineItem label={t('flow.purchased')} value={money(values.gridCost)} />}
      {costs[0] !== 'feedin' && values.credit != null && <LineItem label={t('flow.credit')} value={money(values.credit)} />}
      {values.pumpCost != null && <LineItem label={t('flow.pumpCost')} value={money(values.pumpCost)} />}
      {costs[0] !== 'solarthermal' && values.thermalValue != null && <LineItem label={t('flow.thermalValue')} value={money(values.thermalValue)} />}
      {values.autonomy != null && <LineItem label={t('flow.autonomy')} value={fmt(values.autonomy) + ' %'} />}
      {values.ownShare != null && <LineItem label={t('flow.ownShare')} value={fmt(values.ownShare) + ' %'} />}
      {exists('power') && <p>{t('flow.costInfo')}</p>}
      {canManage && <button className="metric-action" type="button" onClick={onTariffs}>{t('flow.tariffs')}</button>}
    </details>}
  </section>;
}
