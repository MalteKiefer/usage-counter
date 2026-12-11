import { useEffect, useId, useState } from 'react';
import { fetchEnergyPrices } from '../api.js';
import { useT } from '../i18n.js';
import { estimateGasCost, estimateOilCost, priceDate } from '../lib/energyCosts.js';
import { fmt, fmtDateTime, fmtMoney, fmtWallDate, formatDecimalInput, parseDecimalInput } from '../lib/format.js';

const euros = (amount) => fmtMoney(amount, 'EUR');

function MarketPrice({ price, kind, loading }) {
  const t = useT();
  if (loading) return <p className="dashboard-note" role="status">{t('energy.loading')}</p>;
  if (!price) return <p className="dashboard-note" role="status">{t('energy.unavailable')}</p>;
  const half = /^(\d{4})-S([12])$/.exec(price.period);
  const day = priceDate(price.period);
  const period = half ? t('energy.semester', { year: half[1], half: half[2] }) : day == null ? price.period : fmtWallDate(day);
  return (
    <>
      <p className="dashboard-note">{t(`energy.${kind}Reference`, { price: fmt(price.price, 4) })}</p>
      <p className="dashboard-note">
        <a href={price.sourceUrl}>{price.source}</a>{' · '}{t('energy.pricePeriod', { period })}
      </p>
      {price.stale && <p className="dashboard-note" role="status">{t('energy.stale')}</p>}
    </>
  );
}

function OilCosts({ price, loading, suggestedLitres, tankSize }) {
  const t = useT();
  const [quantity, setQuantity] = useState(null);
  const [errorId, headingId] = [useId(), useId()];
  const quantityText = quantity ?? (suggestedLitres > 0 ? formatDecimalInput(suggestedLitres) : '');
  const litres = parseDecimalInput(quantityText);
  const invalid = quantityText !== '' && (!Number.isFinite(litres) || litres <= 0 ||
    (tankSize != null && litres > tankSize));
  const cost = !invalid && price ? estimateOilCost(litres, price.price) : null;
  return (
    <section className="dashboard-energy" aria-labelledby={headingId}>
      <h2 id={headingId}>{t('energy.oilTitle')}</h2>
      <label className="dashboard-energy-quantity">
        {t('energy.oilQuantity')}
        <input inputMode="decimal" value={quantityText} onChange={(event) => setQuantity(event.target.value)}
          aria-invalid={invalid || undefined} aria-describedby={invalid ? errorId : undefined} />
      </label>
      {invalid && <p id={errorId} className="dashboard-note">{t(tankSize != null ? 'energy.oilQuantityLimit' : 'energy.oilQuantityInvalid', {
        volume: fmt(tankSize, 1),
      })}</p>}
      {cost != null && <p className="dashboard-detail-value" aria-live="polite">{euros(cost)}</p>}
      {quantity === null && suggestedLitres > 0 && <p className="dashboard-note">{t('energy.oilSuggestion')}</p>}
      <MarketPrice price={price} kind="oil" loading={loading} />
    </section>
  );
}

function GasCosts({ price, loading, tariff, intervals, timeZone, canManage, onTariffs }) {
  const t = useT();
  const headingId = useId();
  const estimate = tariff && estimateGasCost(intervals, tariff, timeZone);
  const validFrom = tariff && priceDate(tariff.validFrom);
  const compared = estimate && price ? estimate.kWh * price.price : null;
  return (
    <section className="dashboard-energy" aria-labelledby={headingId}>
      <h2 id={headingId}>{t('energy.gasTitle')}</h2>
      {estimate ? <>
        <p className="dashboard-detail-value">{euros(estimate.cost)}</p>
        <p className="dashboard-note">{t('energy.gasCalculation', {
          consumption: fmt(estimate.kWh, 1), base: euros(estimate.baseCost),
        })}</p>
        <p className="dashboard-note">{t('overview.intervalDates', {
          from: fmtDateTime(estimate.from, timeZone), to: fmtDateTime(estimate.to, timeZone),
        })}</p>
        {estimate.partial && <p className="dashboard-note">{t('energy.partialCoverage')}</p>}
      </> : <p className="dashboard-note">{t(!tariff ? 'energy.noTariff' :
        intervals.length ? 'energy.noTariffInterval' : 'energy.noConsumption')}</p>}
      {tariff && <p className="dashboard-note">{t('energy.ownTariffSource', {
        price: fmt(tariff.pricePerKwh, 5), from: validFrom == null ? tariff.validFrom : fmtWallDate(validFrom),
      })}</p>}
      {canManage && onTariffs && <button type="button" className="ghost" onClick={onTariffs}>{t('energy.manageTariff')}</button>}
      <MarketPrice price={price} kind="gas" loading={loading} />
      {Number.isFinite(compared) && <p className="dashboard-note">{t('energy.gasComparison', { cost: euros(compared) })}</p>}
    </section>
  );
}

export default function EnergyCosts({ meter, intervals, timeZone, canManage, onTariffs, suggestedLitres }) {
  const [prices, setPrices] = useState(null);
  useEffect(() => {
    let active = true;
    fetchEnergyPrices().then((result) => {
      if (active) setPrices(result);
    }).catch(() => {
      if (active) setPrices({});
    });
    return () => { active = false; };
  }, []);

  return meter.kind === 'oil'
    ? <OilCosts price={prices?.oil} loading={prices === null} suggestedLitres={suggestedLitres} tankSize={meter.tank_size} />
    : <GasCosts price={prices?.gas} loading={prices === null} tariff={meter.gasTariff} intervals={intervals}
      timeZone={timeZone} canManage={canManage} onTariffs={onTariffs} />;
}
