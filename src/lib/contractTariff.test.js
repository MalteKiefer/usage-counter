import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { extractTariffSuggestions } from './contractTariff.js';

const suggestions = (kind, text) => extractTariffSuggestions(text, kind);
const values = (kind, text) => Object.fromEntries(
  Object.entries(suggestions(kind, text)).map(([key, { value }]) => [key, value]),
);

test('proposes gross electricity charges and retains their source excerpt', () => {
  const parsed = suggestions('power', 'Arbeitspreis brutto     35,23 ct/kWh\nGrundpreis 12,50 €/Monat\nGültig ab 1.6.2026');
  assert.deepEqual(parsed, {
    pricePerUnit: { value: 0.3523, excerpt: 'Arbeitspreis brutto 35,23 ct/kWh' },
    annualBasePrice: { value: 150, excerpt: 'Grundpreis 12,50 €/Monat' },
    validFrom: { value: '2026-06-01', excerpt: 'Gültig ab 1.6.2026' },
  });
});

test('reads an explicitly prefixed unit and a price split across OCR lines', () => {
  const parsed = suggestions('power', 'Grundpreis (€/Jahr): 127,25\nArbeitspreis\n34,70 ct / kWh\nLieferbeginn: 2026-04-01');
  assert.deepEqual(parsed.annualBasePrice, { value: 127.25, excerpt: 'Grundpreis (€/Jahr): 127,25' });
  assert.deepEqual(parsed.pricePerUnit, { value: 0.347, excerpt: 'Arbeitspreis 34,70 ct / kWh' });
  assert.equal(parsed.validFrom.value, '2026-04-01');
});

test('does not confuse drinking water and wastewater rates or recurring charges', () => {
  assert.deepEqual(values('water', [
    'Trinkwasser 2,35 €/m³',
    'Wasser-Grundgebühr 51,20 Euro pro Jahr',
    'Schmutzwassergebühr 2,19 EUR/m3',
    'Abwasser-Grundpreis 21,90 Euro pro Jahr',
    'Abwasser 189,00 EUR/Jahr',
    'Niederschlagswasser 1,47 €/m²',
  ].join('\n')), {
    pricePerUnit: 2.35,
    annualBasePrice: 51.2,
    wastewaterPricePerM3: 2.19,
    wastewaterAnnualBasePrice: 21.9,
  });
});

test('only maps explicit gas calculation inputs with the expected units', () => {
  assert.deepEqual(values('gas', [
    'Arbeitspreis 8,69 ct/kWh',
    'Brennwert (kWh/m³) 11,234',
    'Zustandszahl 0,95',
    'Umrechnungsfaktor 10,672 kWh/m³',
  ].join('\n')), { pricePerKwh: 0.0869, calorificValue: 11.234, conditionNumber: 0.95 });
  assert.deepEqual(values('gas', 'Brennwert 11,25\nUmrechnungsfaktor 0,95\nZustandszahl 1,25 %'), {});
  assert.deepEqual(values('gas', 'Brennwert (kWh/m³) 11,25 9,23\nZustandszahl 0,95 0,91'), {});
});

test('only accepts rates for the actual meter unit and never fabricates missing fields', () => {
  assert.deepEqual(values('pellets', 'Einheitspreis 0,39 €/kg'), { pricePerUnit: 0.39 });
  assert.deepEqual(values('firewood', 'Einheitspreis 120 Euro je Raummeter'), { pricePerUnit: 120 });
  assert.deepEqual(values('firewood', 'Einheitspreis 120 Euro je m³'), {});
  assert.deepEqual(values('power', 'Abwasser 2,19 EUR/m3\nArbeitspreis 0,39 €/kg'), {});
  assert.deepEqual(values('oil', 'Arbeitspreis 1,23 €/l'), {});
});

test('leaves conflicting rates and dates for manual entry', () => {
  assert.deepEqual(values('power', [
    'Arbeitspreis     29,60 ct/kWh     35,23 ct/kWh',
    'Grundpreis 12,50 €/Monat',
    'Grundpreis 150 €/Jahr',
    'Gültig ab 01.01.2026',
    'Vertragsbeginn 01.03.2026',
  ].join('\n')), { annualBasePrice: 150 });
  assert.deepEqual(values('power', 'Arbeitspreis (ct/kWh) 29,60 35,23'), {});
});

test('does not suggest net prices, a previous tariff, discounts or advance payments', () => {
  assert.deepEqual(values('power', [
    'Arbeitspreis netto 29,60 ct/kWh',
    'Bisheriger Arbeitspreis 19,60 ct/kWh',
    'Arbeitspreis brutto 35,23 ct/kWh',
    'Grundpreis 12,50 Euro monatlich zzgl. MwSt.',
    'Monatlicher Abschlag 120 €/Monat',
    'Rabatt auf Grundpreis 15 €/Jahr',
  ].join('\n')), { pricePerUnit: 0.3523 });
});

test('abandons noncalendar dates and ambiguous or out-of-range values', () => {
  assert.deepEqual(values('gas', [
    'Vertragsbeginn 29.02.2026',
    'Preisgarantie gültig ab 01.01.2026',
    'Arbeitspreis -1,32 €/kWh',
    'Grundpreis 1.200 €/Jahr',
    'Arbeitspreis 125 €/kWh',
    'Zustandszahl 25',
  ].join('\n')), {});
  assert.deepEqual(values('gas', 'Grundpreis 1.250,20 €/Jahr\nTarifbeginn 29.02.2024'),
    { annualBasePrice: 1250.2, validFrom: '2024-02-29' });
});

test('ignores excessively long source lines and stops at the documented text budget', () => {
  assert.deepEqual(values('power', 'Arbeitspreis ' + 'x'.repeat(220) + ' 35 ct/kWh'), {});
  assert.deepEqual(values('power', 'x'.repeat(96 * 1024) + '\nArbeitspreis 35 ct/kWh'), {});
});
