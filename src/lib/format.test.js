import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NUMBER_LOCALES } from './locale.js';
import { fmt, formatDecimalInput, parseDecimalInput, parseQuantity, parseWaterReading, quantityChoices, separators } from './format.js';
import { previewDate, fmtDateTime, fmtMonth, fmtShortDate, fmtMoney, nowLocalInput, parseNumber, setFormatPrefs, unitText, weekdayLabel } from './format.js';

const german = { locale: 'de-DE', dates: 'dmy', currency: 'EUR' };
const english = { locale: 'en-US', dates: 'ymd', currency: 'USD' };

test('settings preview follows the property day and the pending date order', () => {
  const midnight = new Date('2026-12-31T23:30:00Z');
  assert.equal(previewDate('dmy', 'Europe/Berlin', midnight), '01.01.2027');
  assert.equal(previewDate('ymd', 'America/New_York', midnight), '2026-12-31');
  assert.equal(previewDate('mdy', 'America/New_York', midnight), '12/31/2026');
});

test('meter edits, tank settings and delivery examples round trip without grouping', () => {
  for (const locale of NUMBER_LOCALES) {
    setFormatPrefs({ ...german, locale });
    for (const value of [0, 2.5, 2500, 3000, 12345, 2119.3, 2100.5, 123.456, 1126.326, 2499, 1e-21]) {
      const input = formatDecimalInput(value);
      assert.equal(quantityChoices(input), null, locale);
      assert.equal(parseQuantity(input), value, locale);
      assert.equal(parseWaterReading(input), value, locale);
    }
    assert.equal(parseQuantity(formatDecimalInput(2499).replace('499', '500')), 2500, locale);
    for (const value of [2500, 3000, 12345]) {
      const displayed = fmt(value, 0);
      const choices = quantityChoices(displayed);
      if (['.', ','].includes(separators().group) && displayed !== String(value)) {
        assert.ok(Number.isNaN(parseQuantity(displayed)), locale);
        assert.deepEqual(choices, [value, value / 1000], locale);
        for (const choice of choices) assert.equal(parseQuantity(formatDecimalInput(choice)), choice);
      } else {
        assert.equal(parseQuantity(displayed), value, locale);
      }
    }
  }
});

test('ambiguous deliveries require a choice while water keeps its decimal convention', () => {
  setFormatPrefs(german);
  assert.deepEqual(quantityChoices(' 2.500 '), [2500, 2.5]);
  assert.deepEqual(quantityChoices('3.000'), [3000, 3]);
  assert.deepEqual(quantityChoices('819.081'), [819081, 819.081]);
  assert.equal(parseWaterReading('819.081'), 819.081);
  assert.equal(parseQuantity('819,081'), 819.081);
  assert.equal(parseQuantity('1.234,56'), 1234.56);
  assert.ok(Number.isNaN(parseQuantity('2.500')));
  assert.ok(Number.isNaN(parseQuantity('2.50x')));
  setFormatPrefs(english);
  assert.deepEqual(quantityChoices('2,500'), [2500, 2.5]);
  assert.equal(parseQuantity('2.500'), 2.5);
});

test('a lone dot stays decimal, so 816.613 is not 816613', () => {
  setFormatPrefs(german);
  assert.equal(parseNumber('816.613'), 816.613);
  setFormatPrefs(english);
  assert.equal(parseNumber('816.613'), 816.613);
});

test('German comma is decimal, dot is thousands', () => {
  setFormatPrefs(german);
  assert.equal(parseNumber('816,613'), 816.613);
  assert.equal(parseNumber('1.234,5'), 1234.5);
  assert.equal(parseNumber('2100,50'), 2100.5);
});

test('English comma is thousands, dot is decimal', () => {
  setFormatPrefs(english);
  assert.equal(parseNumber('1,234.5'), 1234.5);
});

test('a Swiss number format, with its own separators, reads apostrophes as thousands', () => {
  setFormatPrefs({ ...german, locale: 'de-CH' });
  assert.equal(parseNumber("1'234.5"), 1234.5);
});

test('invalid text gives NaN', () => {
  setFormatPrefs(german);
  assert.ok(Number.isNaN(parseNumber('12a')));
  assert.ok(Number.isNaN(parseNumber('')));
  assert.ok(Number.isNaN(parseNumber('1,2.3')));
  assert.ok(Number.isNaN(parseNumber('1 2')));
  assert.ok(Number.isNaN(parseNumber('9'.repeat(310))));
  assert.ok(Number.isNaN(parseDecimalInput('9'.repeat(310))));
  assert.equal(parseNumber('1.234.567'), 1234567);
  setFormatPrefs(english);
  assert.ok(Number.isNaN(parseNumber('1,2')));
  setFormatPrefs({ ...german, locale: 'fr-FR' });
  assert.equal(parseNumber('1 234,5'), 1234.5);
});

test('money uses the chosen currency and the number format', () => {
  setFormatPrefs(german);
  assert.equal(fmtMoney(12.5), '12,50\u00a0€');
  setFormatPrefs(english);
  assert.equal(fmtMoney(12.5), '$12.50');
});

test('dates follow the chosen order and separator', () => {
  setFormatPrefs(german);
  assert.equal(fmtDateTime('2026-11-08T05:15'), '08.11.2026 05:15');
  assert.equal(fmtShortDate('2026-11-08T05:15'), '08.11.');
  assert.equal(fmtMonth('2026-11'), '11.26');
  setFormatPrefs({ ...german, dates: 'mdy' });
  assert.equal(fmtDateTime('2026-11-08T05:15'), '11/08/2026 05:15');
  setFormatPrefs(english);
  assert.equal(fmtDateTime('2026-11-08T05:15'), '2026-11-08 05:15');
  assert.equal(fmtMonth('2026-11'), '26-11');
});

test('form defaults use the current wall time during both occurrences of a repeated hour', () => {
  const previousZone = process.env.TZ;
  process.env.TZ = 'Europe/Berlin';
  try {
    assert.equal(nowLocalInput(new Date('2026-10-25T00:30:00Z')), '2026-10-25T02:30');
    assert.equal(nowLocalInput(new Date('2026-10-25T01:30:00Z')), '2026-10-25T02:30');
  } finally {
    if (previousZone === undefined) delete process.env.TZ;
    else process.env.TZ = previousZone;
  }
});

test('unit text comes from the locale, with fixed symbols where Intl has none', () => {
  assert.equal(unitText('liter', 'de-DE'), 'l');
  assert.equal(unitText('kilogram', 'en-US'), 'kg');
  assert.equal(unitText('kilowatt-hour', 'de-DE'), 'kWh');
  assert.equal(unitText('cubic-meter', 'en-US'), 'm³');
});

test('weekday labels start on Monday and follow the locale', () => {
  assert.equal(weekdayLabel(0, 'de-DE'), 'Mo');
  assert.equal(weekdayLabel(0, 'en-US'), 'Mon');
  assert.equal(weekdayLabel(6, 'en-US'), 'Sun');
});

test('transaction currency survives different display preferences', () => {
  setFormatPrefs({ locale: 'en-US', currency: 'USD', dates: 'mdy' });
  assert.equal(fmtMoney(100, 'EUR'), '€100.00');
  setFormatPrefs({ locale: 'de-DE', currency: 'CHF', dates: 'dmy' });
  assert.equal(fmtMoney(100, 'EUR'), '100,00 €');
});

test('both occurrences of an ambiguous canonical time have distinct displayed offsets', () => {
  setFormatPrefs({ locale: 'de-DE', dates: 'dmy', currency: 'EUR' });
  assert.equal(fmtDateTime('2026-10-25T00:30Z', 'Europe/Berlin'), '25.10.2026 02:30 UTC+02:00');
  assert.equal(fmtDateTime('2026-10-25T01:30Z', 'Europe/Berlin'), '25.10.2026 02:30 UTC+01:00');
  assert.equal(fmtDateTime('2026-10-25T02:30', 'Europe/Berlin'), '25.10.2026 02:30');
});

test('water readings preserve comma and point decimals in every supported number format', async () => {
  const { parseWaterReading, formatWaterInput } = await import('./format.js');
  const { NUMBER_LOCALES } = await import('./locale.js');
  for (const locale of NUMBER_LOCALES) {
    setFormatPrefs({ locale, dates: 'dmy', currency: 'EUR' });
    assert.equal(parseWaterReading('123,456'), 123.456);
    assert.equal(parseWaterReading('123.456'), 123.456);
    assert.equal(parseWaterReading(formatWaterInput(123456)), 123456);
    assert.equal(parseWaterReading(formatWaterInput(123.456)), 123.456);
  }
  assert.ok(Number.isNaN(parseWaterReading('1.123,456')));
  assert.ok(Number.isNaN(parseWaterReading('')));
  assert.equal(parseWaterReading('1123,456'), 1123.456);
});
