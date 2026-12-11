import { createHash } from 'node:crypto';
import { db } from './db.js';
import { dataGeneration } from './backup-state.js';
import { isId } from './validation.js';
import { neighbourError, observationInput, problem, validateReading } from './rules.js';
import { chronologyKey } from '../src/lib/time.js';

export const MAX_CSV_ROWS = 500;
const MAX_CSV_BYTES = 10 * 1024 * 1024;
const DANGEROUS_SPREADSHEET_PREFIX = /^\s*['=+@＝＋－＠-]/u;
const columns = ['meter_id', 'read_at', 'meter', 'note'];

const meterById = db.prepare('SELECT id, object_id, kind, tank_size, tank_unit FROM meters WHERE id = ?');
const existingReading = db.prepare(`
  SELECT meter, note FROM readings WHERE meter_id = ? AND chronology_key(read_at, ?) = ?`);
const exportReadings = db.prepare(`
  SELECT r.meter_id, r.read_at, r.meter, r.note
  FROM readings r JOIN meters m ON m.id = r.meter_id JOIN objects o ON o.id = m.object_id
  WHERE m.object_id = ? ORDER BY r.meter_id, chronology_key(r.read_at, o.time_zone), r.id`);
const insertReading = db.prepare('INSERT INTO readings (meter_id, read_at, meter, note) VALUES (?, ?, ?, ?)');

function csvField(value) {
  return '"' + String(value).replaceAll('"', '""') + '"';
}

export function exportReadingCsv(objectId) {
  const csv = [columns.join(',') + '\r\n'];
  let size = Buffer.byteLength(csv[0]);
  for (const row of exportReadings.iterate(objectId)) {
    const note = DANGEROUS_SPREADSHEET_PREFIX.test(row.note) ? "'" + row.note : row.note;
    const line = [row.meter_id, row.read_at, row.meter, note].map(csvField).join(',') + '\r\n';
    size += Buffer.byteLength(line);
    if (size > MAX_CSV_BYTES) return null;
    csv.push(line);
  }
  return csv.join('');
}

export function classifyReadingCsv(object, items, nowWall, checkCounter) {
  const seen = new Set();
  const candidates = [];
  const statuses = items.map((item, index) => {
    const row = index + 1;
    const conflict = (error) => ({ row, status: 'conflict', error });
    const meter = isId(item?.meter_id) ? meterById.get(item.meter_id) : null;
    if (!meter || meter.object_id !== object.id) return conflict(problem('meter.unknown'));
    const problemFound = validateReading(item, meter, nowWall);
    if (problemFound) return conflict(problemFound);
    if (item.tank_level != null) return conflict(problem('csv.columns'));
    const time = chronologyKey(item.read_at, object.time_zone);
    const key = `${meter.id}:${time}`;
    if (seen.has(key)) return conflict(problem('reading.duplicate'));
    seen.add(key);
    const note = (item.note ?? '').trim();
    const existing = existingReading.get(meter.id, object.time_zone, time);
    if (existing) {
      return existing.meter === item.meter && existing.note === note
        ? { row, status: 'unchanged' }
        : conflict(problem('reading.duplicate'));
    }
    const timestamp = observationInput(item.read_at, object.time_zone);
    const error = timestamp.error ?? checkCounter(meter, timestamp.value, item.meter);
    if (error) return conflict(error);

    candidates.push({ row, meterId: meter.id, readAt: timestamp.value, value: item.meter, note, time });
    return { row, status: 'new' };
  });

  // Existing measurements are checked above. Compare pending measurements in their actual time order.
  candidates.sort((a, b) => a.meterId - b.meterId || a.time - b.time);
  let previous;
  for (const candidate of candidates) {
    if (previous?.meterId === candidate.meterId) {
      const error = neighbourError({ meter: previous.value }, null, candidate.value);
      if (error) statuses[candidate.row - 1] = { row: candidate.row, status: 'conflict', error };
    }
    previous = candidate;
  }

  const result = {
    added: statuses.filter(({ status }) => status === 'new').length,
    unchanged: statuses.filter(({ status }) => status === 'unchanged').length,
    conflicts: statuses.filter(({ status }) => status === 'conflict').length,
    rows: statuses,
  };
  const expected = createHash('sha256')
    .update(JSON.stringify([object.id, dataGeneration(), items, result])).digest('hex');
  return { candidates, result: { ...result, previewId: expected } };
}

export function insertReadingCsv(candidates) {
  for (const { meterId, readAt, value, note } of candidates) {
    insertReading.run(meterId, readAt, value, note);
  }
}
