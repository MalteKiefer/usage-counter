import { formatDecimalInput, parseDecimalInput, parseQuantity } from './format.js';
import { isTankMeter, isWoodFuel, meterFlow, storageUnit, supportsUtilityTariff } from './meters.js';

export function tariffField(meter) {
  if (meter.kind === 'gas' && !isTankMeter(meter)) return 'gasTariff';
  return supportsUtilityTariff(meter) ? 'utilityTariff' : null;
}

export const WASTEWATER_AMOUNTS = ['wastewaterPricePerM3', 'wastewaterAnnualBasePrice'];

export function tariffAmounts(meter) {
  const field = tariffField(meter);
  if (!field) return [];
  if (field === 'gasTariff') return ['pricePerKwh', 'annualBasePrice', 'calorificValue', 'conditionNumber'];
  return ['pricePerUnit', 'annualBasePrice', ...(meter.kind === 'water' ? WASTEWATER_AMOUNTS : [])];
}

// The tariff editor, OCR review and saved document must describe each amount the same way.
export function tariffLabels(meter, t) {
  const flow = meterFlow(meter.kind);
  const unit = documentUnit(meter);
  let rate = 'pricePerUnit';
  if (meter.kind === 'water') rate = 'drinkingPrice';
  if (flow === 'export') rate = 'exportPrice';
  if (flow === 'yield') rate = 'referencePrice';
  return [...tariffAmounts(meter), 'validFrom'].map((name) => ({
    name, label: t('energy.' + (name === 'pricePerUnit' ? rate : name), { unit }),
  }));
}

export function tariffHint(meter) {
  if (meter.kind === 'gas') return 'energy.tariffHint';
  if (meter.kind === 'water') return 'energy.waterHint';
  const flow = meterFlow(meter.kind);
  if (flow === 'export' || flow === 'yield') return 'energy.' + flow + 'Hint';
  return 'energy.utilityHint';
}

export function draftValues(tariff, fields) {
  return {
    ...Object.fromEntries(fields.map((field) => [field, tariff?.[field] != null ? formatDecimalInput(tariff[field]) : ''])),
    validFrom: tariff?.validFrom ?? '',
  };
}

export function documentUnit(meter) {
  if (isTankMeter(meter)) return storageUnit(meter.kind, meter.tank_unit);
  return meter.kind === 'water' ? 'm³' : 'kWh';
}

export function reviewModes(meter, kind) {
  return ['metadata', ...(tariffField(meter) && kind !== 'refill' ? ['tariff'] : []),
    ...(isTankMeter(meter) && kind !== 'contract' ? ['refill'] : [])];
}

// Apply only the selected action. In particular a total divided by volume is
// informational and must never implicitly replace a contractual unit price.
export function documentReview(meter, kind, mode, draft, filledAt, revision) {
  if (!reviewModes(meter, kind).includes(mode)) return { error: 'err.document.invalid' };
  const quantity = draft.quantity ? parseQuantity(draft.quantity) : null;
  const total = draft.total ? parseQuantity(draft.total) : null;
  const bad = (n) => n != null && (!Number.isFinite(n) || n < 0);
  if (bad(quantity) || quantity === 0 || bad(total)) return { error: 'form.invalidNumber' };
  const review = {};
  if (draft.provider?.trim()) review.provider = draft.provider.trim();
  if (draft.invoiceDate) review.invoiceDate = draft.invoiceDate;
  if (revision) review.ocrRevision = revision;
  if (quantity != null) review.unit = documentUnit(meter);

  if (mode === 'refill') {
    const counter = draft.meter ? parseQuantity(draft.meter) : null;
    const level = draft.levelAfter ? parseQuantity(draft.levelAfter) : null;
    if (!filledAt) return { error: 'form.chooseTime' };
    if (quantity == null || bad(counter) || bad(level)) return { error: 'form.invalidNumber' };
    if (isWoodFuel(meter.kind) && level != null && level < quantity) return { error: 'err.refill.belowDelivery' };
    review.refill = {
      filled_at: filledAt, meter: counter, liters: quantity, total_eur: total,
      currency: draft.currency, level_after: level, note: draft.note ?? '',
    };
    return { review };
  }

  if (total != null) {
    review.total = total;
    review.currency = draft.currency;
  }
  if (quantity != null) review.quantity = quantity;
  if (mode === 'tariff') {
    if (draft.currency !== 'EUR') return { error: 'documents.eurOnly' };
    const tariff = { validFrom: draft.validFrom };
    for (const name of tariffAmounts(meter)) {
      const amount = !draft[name] && WASTEWATER_AMOUNTS.includes(name) ? 0 : parseDecimalInput(draft[name] ?? '');
      if (!Number.isFinite(amount) || (amount === 0 && ['calorificValue', 'conditionNumber'].includes(name))) {
        return { error: 'form.invalidNumber' };
      }
      tariff[name] = amount;
    }
    if (!tariff.validFrom) return { error: 'err.document.invalid' };
    review.tariff = tariff;
  } else if (!review.provider && total == null) return { error: 'documents.metadataRequired' };
  return { review };
}
