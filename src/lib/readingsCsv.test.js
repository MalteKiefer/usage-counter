import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseReadingCsv, readCsvFile } from './readingsCsv.js';

test('split exports at 500 readings and retain the header and quoted multibyte notes in each file', async () => {
  const header = 'meter_id,read_at,meter,note\r\n';
  const row = '1,2026-01-01T10:00,2,"Öl, ""grün""\n測定"\r\n';
  const file = (count) => new Blob([header, row.repeat(count)]);
  const first = await readCsvFile(file(500));
  assert.equal(first.length, 500);
  assert.equal(first.at(-1).note, 'Öl, "grün"\n測定');
  await assert.rejects(readCsvFile(file(501)), /csv.limit/);
  assert.deepEqual(await readCsvFile(file(1)), [first[0]]);
  const large = new Blob([header, row.replace('測定', '測'.repeat(180)).repeat(500)]);
  assert.ok(large.size > 250 * 1024);
  assert.ok((await large.text()).length < 250 * 1024);
  await assert.rejects(readCsvFile(large), /csv.limit/);
});

test('reads CSV quotes, embedded line endings and safe spreadsheet notes', () => {
  const csv = '\uFEFFmeter_id,read_at,meter,note\r\n"1","2026-10-25T01:30Z","12.5","First, then ""second""\nline"\r\n"2","2026-10-25T01:30Z","1e+21","\'=text"';
  assert.deepEqual(parseReadingCsv(csv), [
    { meter_id: 1, read_at: '2026-10-25T01:30Z', meter: 12.5, note: 'First, then "second"\nline' },
    { meter_id: 2, read_at: '2026-10-25T01:30Z', meter: 1e21, note: '=text' },
  ]);
});

test('rejects invalid CSV without silently truncating columns', () => {
  const header = 'meter_id,read_at,meter,note\n';
  assert.throws(() => parseReadingCsv('anything\n'), /csv.header/);
  assert.throws(() => parseReadingCsv(header), /csv.empty/);
  assert.throws(() => parseReadingCsv(header + '1,2026-01-01T10:00,2,"open'), /csv.format/);
  assert.throws(() => parseReadingCsv(header + '1,2026-01-01T10:00,2,"quote"tail'), /csv.format/);
});
