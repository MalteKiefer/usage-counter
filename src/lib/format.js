import { DEFAULT_PREFS } from './locale.js';
import { formatObservation, observationChoices, wallNow } from './time.js';
import { localWallMs } from './derive.js';

// Number, date and currency formats follow the user's preferences; the app shell sets them once per render.
let prefs = { locale: DEFAULT_PREFS.locale, dates: DEFAULT_PREFS.dates, currency: DEFAULT_PREFS.currency };

export function setFormatPrefs(next) {
  prefs = { locale: next.locale, dates: next.dates, currency: next.currency };
}

export const formatLocale = () => prefs.locale;

const formatters = new Map();
function cached(key, make) {
  if (!formatters.has(key)) formatters.set(key, make());
  return formatters.get(key);
}

export const fmt = (value, digits = 1, minimum = 0) =>
  value == null || Number.isNaN(value)
    ? 'n/a'
    : cached(`n:${prefs.locale}:${digits}:${minimum}`, () =>
        new Intl.NumberFormat(prefs.locale, { maximumFractionDigits: digits, minimumFractionDigits: minimum }),
      ).format(value);

export const fmtMoney = (value, currency = prefs.currency) =>
  value == null || Number.isNaN(value)
    ? 'n/a'
    : cached(`m:${prefs.locale}:${currency}`, () =>
        new Intl.NumberFormat(prefs.locale, {
          style: 'currency',
          currency,
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        }),
      ).format(value);

// Units that ECMA-402 does not know get a fixed symbol. The others come from Intl, so they follow the locale.
const UNIT_SYMBOLS = { 'cubic-meter': 'm³', 'kilowatt-hour': 'kWh', 'stacked-cubic-meter': 'rm' };

// Short unit text of a unit (for example 'liter' or 'kilogram') in the current locale, like "L" or "kg".
export function unitText(unit, locale = prefs.locale) {
  if (UNIT_SYMBOLS[unit]) return UNIT_SYMBOLS[unit];
  const parts = cached(`u:${locale}:${unit}`, () =>
    new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'short' }).formatToParts(1),
  );
  return parts.find((part) => part.type === 'unit')?.value ?? unit;
}

// Separators of the current number format, read from the locale instead of a fixed table.
export function separators(locale = prefs.locale) {
  const parts = cached(`s:${locale}`, () => new Intl.NumberFormat(locale).formatToParts(12345.6));
  return {
    group: parts.find((part) => part.type === 'group')?.value ?? ',',
    decimal: parts.find((part) => part.type === 'decimal')?.value ?? '.',
  };
}

const pad = (n) => String(n).padStart(2, '0');
const SEPARATOR = { dmy: '.', ymd: '-', mdy: '/' };

// Joins the named parts in the chosen date order, for example 'dmy' gives 01.11.2026.
function joinDate(order, parts, keys = order.split('')) {
  return keys.map((key) => parts[key]).join(SEPARATOR[order]);
}

// Preview the date at the property even when the browser is in a different time zone.
export function previewDate(order, timeZone, now) {
  const [y, m, d] = wallNow(timeZone || undefined, now).slice(0, 10).split('-');
  return joinDate(order, { d, m, y });
}

// Legacy rows keep the recorded clock value. UTC readings display in their property zone.
export function fmtDateTime(readAt, timeZone) {
  const wall = formatObservation(readAt, timeZone);
  const [date, time] = wall.split('T');
  const [y, m, d] = date.split('-');
  const result = `${joinDate(prefs.dates, { d, m, y })} ${time}`;
  if (!timeZone || !readAt.endsWith('Z') || observationChoices(wall, timeZone).length < 2) return result;
  const offset = (Date.parse(wall + 'Z') - Date.parse(readAt)) / 60_000;
  const absolute = Math.abs(offset);
  return `${result} UTC${offset < 0 ? '−' : '+'}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}`;
}

// Day and month only, as used on chart axes. The German style keeps the trailing dot.
export const fmtShortDate = (timestamp, timeZone) => {
  const readAt = formatObservation(timestamp, timeZone);
  const parts = { d: readAt.slice(8, 10), m: readAt.slice(5, 7) };
  if (prefs.dates === 'dmy') return `${joinDate('dmy', parts, ['d', 'm'])}.`;
  return joinDate(prefs.dates, parts, ['m', 'd']);
};

// Takes wall-clock ms (see wallMs in derive.js), so it reads UTC parts to avoid a time zone shift.
export function fmtWallDate(wallTime) {
  const d = new Date(wallTime);
  return joinDate(prefs.dates, {
    d: pad(d.getUTCDate()),
    m: pad(d.getUTCMonth() + 1),
    y: String(d.getUTCFullYear()).padStart(4, '0'),
  });
}

export const fmtMonth = (ym) => {
  const [year, month] = ym.split('-');
  const parts = { m: month, y: year.slice(2) };
  return joinDate(prefs.dates, parts, prefs.dates === 'ymd' ? ['y', 'm'] : ['m', 'y']);
};

// Weekday name for an index where 0 is Monday, in the current locale.
export function weekdayLabel(index, locale = prefs.locale) {
  const monday = Date.UTC(2024, 0, 1);
  return cached(`w:${locale}`, () => new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' })).format(
    new Date(monday + index * 86_400_000),
  );
}

export function nowLocalInput(date = new Date()) {
  return new Date(localWallMs(date)).toISOString().slice(0, 16);
}

// Reads a number typed in the current locale. A lone decimal sign of the other kind is read as decimal
// when it is a dot, so "816.613" stays 816.613 even where the dot is a thousands sign.
export function parseNumber(text) {
  const { group, decimal } = separators();
  let value = String(text).trim();
  if (/\s/.test(group)) value = value.replace(/[ \u00a0\u202f]/g, group);
  if (group === '’') value = value.replaceAll("'", group);

  let decimalMark = decimal;
  let groupMark = group;
  if (value.includes(decimal) && value.lastIndexOf(group) > value.lastIndexOf(decimal)) {
    [decimalMark, groupMark] = [group, decimal];
  } else if (!value.includes(decimal) && value.split('.').length === 2) {
    decimalMark = '.';
  }

  const [whole, fraction, extra] = value.split(decimalMark);
  if (extra !== undefined || (fraction !== undefined && !/^\d+$/.test(fraction))) return NaN;
  const groups = whole.split(groupMark);
  if (!/^-?\d+$/.test(groups[0])) return NaN;
  if (groups.length > 1 && (!/^-?\d{1,3}$/.test(groups[0]) || groups.slice(1).some((g) => !/^\d{3}$/.test(g)))) {
    return NaN;
  }

  const parsed = Number(groups.join('') + (fraction === undefined ? '' : `.${fraction}`));
  return Number.isFinite(parsed) ? parsed : NaN;
}

// A single grouping mark can also be the decimal point from a different locale.
// Both choices are written back ungrouped, so neither can trigger another choice.
export function quantityChoices(text) {
  const match = /^(\d{1,3})([.,])(\d{3})$/.exec(String(text).trim());
  if (!match || match[2] !== separators().group) return null;
  const grouped = Number(match[1] + match[3]);
  const decimal = Number(match[1] + '.' + match[3]);
  return grouped === decimal ? null : [grouped, decimal];
}

export function parseQuantity(text) {
  return quantityChoices(text) ? NaN : parseNumber(text);
}

// Inputs that request ungrouped decimals accept a dot or comma regardless of the browser's locale.
export function parseDecimalInput(text) {
  const clean = text.trim();
  if (!/^\d+(?:[.,]\d+)?$/.test(clean)) return NaN;
  const parsed = Number(clean.replace(',', '.'));
  return Number.isFinite(parsed) ? parsed : NaN;
}

export const parseWaterReading = parseDecimalInput;

export function formatDecimalInput(value) {
  return cached(`decimal-input:${prefs.locale}`, () => new Intl.NumberFormat(prefs.locale, {
    useGrouping: false,
    maximumSignificantDigits: 21,
  })).format(value);
}

export const formatWaterInput = formatDecimalInput;
