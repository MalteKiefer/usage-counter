import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseReadingCsv } from './readingsCsv.js';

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
