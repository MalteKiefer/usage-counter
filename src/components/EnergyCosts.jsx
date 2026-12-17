import { useEffect, useId, useState } from 'react';
import { fetchEnergyPrices } from '../api.js';
import { useT } from '../i18n.js';
import { estimateGasCost, estimateOilCost, estimateUtilityCost, priceDate } from '../lib/energyCosts.js';
import { fmt, fmtDateTime, fmtMoney, fmtWallDate, formatDecimalInput, parseDecimalInput, quantityChoices } from '../lib/format.js';
import { meterFlow } from '../lib/meters.js';
import { QuantityHint } from './QuantityField.jsx';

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

function OilCosts({ price, loading, suggestedLitres, tankSize, lastPrice, timeZone, children }) {
  const t = useT();
  const [quantity, setQuantity] = useState(null);
  const [errorId, headingId] = [useId(), useId()];
  const quantityText = quantity ?? (suggestedLitres > 0 ? formatDecimalInput(suggestedLitres) : '');
  const ambiguous = quantityChoices(quantityText);
  const litres = ambiguous ? NaN : parseDecimalInput(quantityText);
  const invalid = !ambiguous && quantityText !== '' && (!Number.isFinite(litres) || litres <= 0 ||
    (tankSize != null && litres > tankSize));
  const historical = !loading && !price ? lastPrice : null;
  const cost = invalid ? null : estimateOilCost(litres, price?.price ?? historical?.price);
  return (
    <section className="dashboard-energy" aria-labelledby={headingId}>
      <h2 id={headingId}>{t('energy.oilTitle')}</h2>
      {cost != null && <p className="dashboard-detail-value" aria-live="polite">
        {t('energy.approximate', { cost: fmtMoney(cost, historical?.currency ?? 'EUR') })}
      </p>}
      {!invalid && litres > 0 && <p className="dashboard-note">{t(quantity === null ? 'energy.oilSuggestedVolume' : 'energy.oilChosenVolume', {
        volume: fmt(litres, 3),
      })}</p>}
      {historical && <p className="dashboard-note">{t('energy.lastDeliveryPrice', {
        date: fmtDateTime(historical.date, timeZone).replace(' ', '\u00a0'), price: fmt(historical.price, 4), currency: historical.currency,
      })}</p>}
      <MarketPrice price={price} kind="oil" loading={loading} />
      <details className="dashboard-disclosure" open={!(suggestedLitres > 0) || undefined}>
        <summary>{t('energy.oilAdjust')}</summary>
        <label className="dashboard-energy-quantity">
          {t('energy.oilQuantity')}
          <input inputMode="decimal" value={quantityText} onChange={(event) => setQuantity(event.target.value)}
            aria-invalid={invalid || undefined} aria-describedby={invalid ? errorId : undefined} />
        </label>
        {ambiguous && <QuantityHint value={quantityText} unit="l" onChoose={setQuantity} />}
        {invalid && <p id={errorId} className="dashboard-note">{t(tankSize != null ? 'energy.oilQuantityLimit' : 'energy.oilQuantityInvalid', {
          volume: fmt(tankSize, 1),
        })}</p>}
        {quantity !== null && suggestedLitres > 0 && <button type="button" className="ghost" onClick={() => setQuantity(null)}>
          {t('energy.useSuggestion')}
        </button>}
      </details>
      {children}
    </section>
  );
}

function GasCosts({ price, loading, tariff, intervals, timeZone, canManage, onTariffs, children }) {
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
      {children}
    </section>
  );
}

function UtilityCosts({ meter, intervals, timeZone, unit, hasGarden, canManage, onTariffs }) {
  const t = useT();
  const headingId = useId();
  const tariff = meter.utilityTariff;
  const estimate = tariff && estimateUtilityCost(intervals, tariff, timeZone, hasGarden, meter.kind);
  const flow = meterFlow(meter.kind);
  const credit = flow === 'export' || flow === 'yield';
  const title = meter.kind === 'pv' ? 'energy.pvTitle' : credit ? `energy.${flow}Title` : 'energy.utilityTitle';
  const validFrom = tariff && priceDate(tariff.validFrom);
  const water = meter.kind === 'water';
  const unavailable = credit ? 'energy.noValueTariff' : 'energy.noUtilityTariff';
  const empty = credit ? 'energy.noOutput' : 'energy.noConsumption';
  const quantityLine = water ? 'energy.drinkingLine' : credit ? `energy.${flow}Line` : 'energy.consumptionLine';
  const lines = estimate && [
    [t(quantityLine, { volume: fmt(estimate.volume, 3), unit }), estimate.supply],
    ...(credit && !estimate.baseCost ? [] : [[t('energy.baseLine'), estimate.baseCost]]),
    ...(water && tariff.wastewaterPricePerM3 && !estimate.wastewaterIncomplete
      ? [[t('energy.wastewaterLine', { volume: fmt(estimate.wastewaterVolume, 3) }), estimate.wastewater]] : []),
    ...(estimate.wastewaterBase ? [[t('energy.wastewaterBaseLine'), estimate.wastewaterBase]] : []),
  ];
  return (
    <section className="dashboard-energy" aria-labelledby={headingId}>
      <h2 id={headingId}>{t(title)}</h2>
      {estimate ? <>
        <p className="dashboard-detail-value">{t(estimate.wastewaterIncomplete ? 'energy.partialAmount' : 'energy.approximate', {
          cost: euros(estimate.cost),
        })}</p>
        <p className="dashboard-note">{t('overview.intervalDates', {
          from: fmtDateTime(estimate.from, timeZone), to: fmtDateTime(estimate.to, timeZone),
        })}</p>
        <dl className="dashboard-cost-lines">
          {lines.map(([label, amount]) => <div key={label}><dt>{label}</dt><dd>{euros(amount)}</dd></div>)}
        </dl>
        {estimate.wastewaterIncomplete && <p className="dashboard-note">{t('energy.wastewaterIncomplete')}</p>}
        {estimate.partial && <p className="dashboard-note">{t('energy.partialCoverage')}</p>}
      </> : <p className="dashboard-note">{t(!tariff ? unavailable : intervals.length ? 'energy.noTariffInterval' : empty)}</p>}
      {tariff && <p className="dashboard-note">{t('energy.ownUtilitySource', {
        price: fmt(tariff.pricePerUnit, 5), unit, from: validFrom == null ? tariff.validFrom : fmtWallDate(validFrom),
      })}</p>}
      {canManage && onTariffs && <button type="button" className="ghost" onClick={onTariffs}>{t('energy.manageTariff')}</button>}
    </section>
  );
}

function MarketCosts({ meter, intervals, timeZone, canManage, onTariffs, suggestedLitres, lastPrice }) {
  const t = useT();
  const [prices, setPrices] = useState(null);
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    let pending = false;
    let next = 0;
    async function readPrices() {
      if (pending || Date.now() < next || document.hidden) return;
      pending = true;
      try {
        const result = await fetchEnergyPrices();
        if (active) setPrices(result);
      } catch {
        if (active) setPrices((old) => ({
          oil: old?.oil && { ...old.oil, stale: true },
          gas: old?.gas && { ...old.gas, stale: true },
        }));
      } finally {
        pending = false;
        next = Date.now() + 15 * 60_000;
        if (active) setBusy(false);
      }
    }
    void readPrices();
    const timer = setInterval(readPrices, 60_000);
    window.addEventListener('focus', readPrices);
    document.addEventListener('visibilitychange', readPrices);
    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener('focus', readPrices);
      document.removeEventListener('visibilitychange', readPrices);
    };
  }, [refresh]);

  const refreshButton = (
    <button className="ghost price-refresh" type="button" disabled={busy || prices === null} onClick={() => {
      setBusy(true);
      setRefresh((value) => value + 1);
    }}>{t(busy ? 'energy.loading' : 'energy.refresh')}</button>
  );
  return meter.kind === 'oil'
    ? <OilCosts price={prices?.oil} loading={prices === null} suggestedLitres={suggestedLitres}
        tankSize={meter.tank_size} lastPrice={lastPrice} timeZone={timeZone}>{refreshButton}</OilCosts>
    : <GasCosts price={prices?.gas} loading={prices === null} tariff={meter.gasTariff} intervals={intervals}
        timeZone={timeZone} canManage={canManage} onTariffs={onTariffs}>{refreshButton}</GasCosts>;
}

export default function EnergyCosts(props) {
  return props.meter.kind === 'oil' || props.meter.kind === 'gas'
    ? <MarketCosts {...props} /> : <UtilityCosts {...props} />;
}
