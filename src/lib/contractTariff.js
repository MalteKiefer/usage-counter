// Extract possible tariff fields from German contracts. A proposal never updates a tariff.
const SUPPLY_UNIT = {
  gas: /^kwh$/i, power: /^kwh$/i, water: /^m\^?3$/i,
  pellets: /^kg$/i, firewood: /^(?:rm|raummeter)$/i,
};
const MAX_EXCERPT = 220;
const MAX_TEXT = 96 * 1024;
const NUMBER = String.raw`[-+]?(?:\d{1,3}(?:[. ]\d{3}){1,3}(?:,\d{1,6})?|\d{1,8}(?:[.,]\d{1,6})?)`;
const AMOUNT = String.raw`(?<![\d.,+\-])(${NUMBER})(?![\d.,])`;
const CURRENCY = String.raw`(Euro|EUR|€|Cent|ct)\s*\.?\s*`;
const PER = String.raw`(?:/|\bpro\b|\bje\b)\s*`;
const UNIT = String.raw`(kWh|m\^?3|kg|rm|Raummeter|Monat|Jahr|a|monatlich|jährlich)\b`;
const PRICE_UNIT = CURRENCY + String.raw`(?:${PER}${UNIT}|(monatlich|jährlich)\b)`;
const PRICE = new RegExp(String.raw`${AMOUNT}\s*${PRICE_UNIT}`, 'gi');
const PRICE_REVERSED = new RegExp(String.raw`${PRICE_UNIT}\s*\)?\s*:?\s*${AMOUNT}`, 'gi');
const WASTEWATER = /(?:abwasser|schmutzwasser|kanalgebühr)/i;
const SUPPLY = /(?:arbeitspreis|verbrauchspreis|mengenpreis|trinkwasser|frischwasser|wasserpreis|kwh-preis|einheitspreis)/i;
const BASE = /(?:grundpreis|grundgebühr|bereitstellungspreis|zählergebühr)/i;
const PRICE_LABEL = new RegExp([WASTEWATER, SUPPLY, BASE].map(({ source }) => source).join('|'), 'i');
const NON_GROSS_PRICE = /\bnetto(?:preis)?\b|\bohne\s+(?:mwst|mehrwertsteuer|umsatzsteuer)|\bzzgl\b/i;
const OTHER_PRICE = /\b(?:abschlag|bonus|rabatt|niederschlagswasser|bisherig(?:e|er|en|es))\b/i;
const START_DATE = /\b(?:gültig\s+ab|wirksam\s+ab|(?:liefer|vertrags|tarif)beginn)\s*:?\s*(\d{4}-\d{2}-\d{2}|\d{1,2}\.\s*\d{1,2}\.\s*\d{4})(?!\d)/gi;
const CALORIFIC_UNIT = String.raw`kwh\s*/\s*m\^?3\b`;
const CALORIFIC = new RegExp(String.raw`\bbrennwert\s*:?\s*${AMOUNT}\s*${CALORIFIC_UNIT}`, 'gi');
const CALORIFIC_REVERSED = new RegExp(String.raw`\bbrennwert\s*\(?${CALORIFIC_UNIT}\)?\s*:?\s*${AMOUNT}(?!\s+\d)`, 'gi');
const CONDITION = new RegExp(String.raw`\bzustandszahl\s*:?\s*${AMOUNT}(?!\s*[%‰]|\s+\d)`, 'gi');

function number(raw) {
  // A dot followed by exactly three digits could also be a German thousands separator.
  if (/^\+?[1-9]\d{0,2}\.\d{3}$/.test(raw)) return NaN;
  if (/^\+?\d{1,3}(?:\.\d{3}){2,3}$/.test(raw)) return Number(raw.replaceAll('.', ''));
  const normalized = raw.includes(',')
    ? raw.replace(/[. ]/g, '').replace(',', '.')
    : raw.replaceAll(' ', '');
  return Number(normalized);
}

function isoDate(raw) {
  const parts = raw.split('.').map((part) => part.trim());
  const date = parts.length === 3 ? `${parts[2]}-${parts[1].padStart(2, '0')}-${parts[0].padStart(2, '0')}` : raw;
  const instant = Date.parse(date + 'T00:00:00Z');
  return Number.isFinite(instant) && new Date(instant).toISOString().slice(0, 10) === date ? date : null;
}

function priceCandidates(line) {
  const direct = [...line.matchAll(PRICE)].map(([, amount, currency, unit, period]) => ({ amount, currency, unit: unit ?? period }));
  if (direct.length) return direct;
  return [...line.matchAll(PRICE_REVERSED)]
    .filter((match) => !/^\s+\d/.test(line.slice(match.index + match[0].length)))
    .map(([, currency, unit, period, amount]) => ({ amount, currency, unit: unit ?? period }));
}

function collectPrices(line, kind, add) {
  // Net rates and unrelated payments must never be shown as gross consumption rates.
  if (!PRICE_LABEL.test(line) || NON_GROSS_PRICE.test(line) || OTHER_PRICE.test(line)) return;
  const wastewater = WASTEWATER.test(line);
  if (wastewater && (kind !== 'water' || SUPPLY.test(line))) return;
  for (const { amount, currency, unit } of priceCandidates(line)) {
    const raw = number(amount);
    if (!Number.isFinite(raw) || raw < 0) continue;
    const euros = /^(?:ct|cent)$/i.test(currency) ? raw / 100 : raw;
    const monthly = /^(?:monat|monatlich)$/i.test(unit);
    const annually = /^(?:jahr|jährlich|a)$/i.test(unit);
    if ((monthly || annually) && BASE.test(line)) {
      add(wastewater ? 'wastewaterAnnualBasePrice' : 'annualBasePrice', euros * (monthly ? 12 : 1), 0, 100000);
    }
    if (SUPPLY_UNIT[kind].test(unit) && (SUPPLY.test(line) || wastewater)) {
      add(wastewater ? 'wastewaterPricePerM3' : kind === 'gas' ? 'pricePerKwh' : 'pricePerUnit', euros, 0, kind === 'gas' ? 100 : 100000);
    }
  }
}

export function extractTariffSuggestions(text, kind) {
  if (!Object.hasOwn(SUPPLY_UNIT, kind) || typeof text !== 'string') return {};
  const values = new Map();
  const lines = text.slice(0, MAX_TEXT).replaceAll('\f', '\n\n')
    .split(/\r\n|[\r\n]/).map((line) => line.replace(/\s+/g, ' ').trim());
  for (let index = 0; index < lines.length; index++) {
    const next = lines[index + 1] ?? '';
    const wrapped = (PRICE_LABEL.test(lines[index]) || /(?:brennwert|zustandszahl|gültig\s+ab|wirksam\s+ab|(?:liefer|vertrags|tarif)beginn)\s*:?$/i.test(lines[index])) &&
      !/\d/.test(lines[index]) && /^\d/.test(next);
    const excerpt = wrapped ? lines[index] + ' ' + next : lines[index];
    if (!excerpt || excerpt.length > MAX_EXCERPT) continue;
    const line = excerpt.normalize('NFKC').replaceAll('\u00ad', '');
    function add(field, value, min, max) {
      if (typeof value === 'number') {
        if (!Number.isFinite(value) || value < min || value > max) return;
        value = Number(value.toFixed(8));
      }
      if (value === null) return;
      if (!values.has(field)) values.set(field, new Map());
      const options = values.get(field);
      if (options.size >= 2 || options.has(value)) return;
      options.set(value, { value, excerpt });
    }
    collectPrices(line, kind, add);
    if (!/\b(?:preisgarantie|preisbindung)\b/i.test(line)) {
      for (const [, date] of line.matchAll(START_DATE)) add('validFrom', isoDate(date));
    }
    if (kind === 'gas') {
      for (const [, amount] of [...line.matchAll(CALORIFIC), ...line.matchAll(CALORIFIC_REVERSED)]) add('calorificValue', number(amount), 1, 25);
      for (const [, amount] of line.matchAll(CONDITION)) add('conditionNumber', number(amount), 0.1, 2);
    }
  }
  return Object.fromEntries([...values].filter(([, options]) => options.size === 1).map(([field, options]) => [field, options.values().next().value]));
}
