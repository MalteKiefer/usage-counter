import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareTableRows } from './tableRows.js';

const columns = [
  { key: 'id', value: ({ id }) => id },
  { key: 'date', value: ({ time }) => time, text: ({ date }) => date },
  { key: 'amount', value: ({ amount }) => amount, text: ({ displayed }) => displayed },
  { key: 'note', value: ({ note }) => note },
];
const rows = [
  { id: 1, time: 1609372800000, date: '31.12.2020', amount: 2469.5, displayed: '2.469,5 l', note: 'Öl für Haus 10' },
  { id: 2, time: 1609459200000, date: '01.01.2021', amount: 950, displayed: '950 l', note: 'Öl für Haus 2' },
  { id: 3, amount: null, displayed: 'n/a', note: 'Pause' },
  { id: 4, amount: 950, displayed: '950 l', note: 'Straße' },
];

function ids(options) {
  return prepareTableRows(rows, columns, { locale: 'de-DE', ...options }).map(({ id }) => id);
}

test('sorts raw dates and numbers, with stable ties and missing values last', () => {
  assert.deepEqual(ids({ sort: { key: 'date', direction: 'desc' } }), [2, 1, 3, 4]);
  assert.deepEqual(ids({ sort: { key: 'amount', direction: 'asc' } }), [2, 4, 1, 3]);
  assert.deepEqual(ids({ sort: { key: 'amount', direction: 'desc' } }), [1, 2, 4, 3]);
  assert.deepEqual(ids({ sort: { key: 'note', direction: 'asc' } }), [2, 1, 3, 4]);
  assert.deepEqual(rows.map(({ id }) => id), [1, 2, 3, 4]);
});

test('combines column filters and matches formatted and ungrouped amounts', () => {
  assert.deepEqual(ids({ filters: { note: ' ol ', amount: '2469' } }), [1]);
  assert.deepEqual(ids({ filters: { date: '01.01.2021', amount: '950' } }), [2]);
  assert.deepEqual(ids({ filters: { amount: '2.469,5' } }), [1]);
  assert.deepEqual(ids({ filters: { note: 'strasse' } }), [4]);
  assert.deepEqual(ids({ filters: { amount: 'n/a' } }), [3]);
  assert.deepEqual(ids({ filters: { date: '1609459200000' } }), []);
  assert.deepEqual(ids({ filters: { note: 'pause', amount: '950' } }), []);
});

test('accepts a comparator for amounts with different currencies', () => {
  const values = [
    { currency: 'USD', amount: 10 },
    { currency: 'EUR', amount: 100 },
    { currency: 'EUR', amount: 2 },
  ];
  const price = {
    key: 'price', value: (row) => row,
    compare: (a, b, collator) => collator.compare(a.currency, b.currency) || a.amount - b.amount,
  };
  assert.deepEqual(prepareTableRows(values, [price], { sort: { key: 'price', direction: 'asc' } }),
    [values[2], values[1], values[0]]);
});
