import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { db, deserializeMeter } from './db.js';
import { dataGeneration, recordRestore } from './backup-state.js';
import { exportContractDocuments, restoreContractDocuments, validateContractDocuments } from './contract-documents.js';
import { chronologyKey, validTimeZone } from '../src/lib/time.js';
import { isId } from './validation.js';
import { isTankMeter, METER_KINDS } from '../src/lib/meters.js';
import {
  nameError,
  problem,
  neighbourError,
  serialError,
  tankError,
  tankUnitError,
  densityError,
  gasTariffError,
  utilityTariffError,
  serializeUtilityTariff,
  validateReading,
  validateRefill,
  validateTankLevel,
} from './rules.js';

export const BACKUP_FORMAT = 'usage-counter-backup';
// Version 5 includes utility tariffs and contract documents.
export const BACKUP_VERSION = 5;
const MAX_RESTORE_ID = Math.floor(Number.MAX_SAFE_INTEGER / 2);


// Carries a code and its values, like the validators do, so the client can translate it.
export class BackupError extends Error {
  constructor(code, params) {
    super(code);
    this.code = code;
    this.params = params;
  }
}

const fail = (code, params) => {
  throw new BackupError(code, params);
};

const TABLES = ['objects', 'meters', 'readings', 'refills', 'tank_levels'];

const EXPORT_QUERIES = {
  objects: 'SELECT id, name, time_zone FROM objects ORDER BY id',
  meters: 'SELECT id, object_id, kind, name, sub_of, serial, tank_size, tank_unit, tank_density, gas_tariff, utility_tariff FROM meters ORDER BY id',
  readings: 'SELECT id, meter_id, read_at, meter, tank_level, note FROM readings ORDER BY id',
  refills: 'SELECT id, meter_id, filled_at, meter, liters, total_eur, currency, level_after, note FROM refills ORDER BY id',
  tank_levels: 'SELECT id, meter_id, read_at, level, note FROM tank_levels ORDER BY id',
};

// Build a bounded JSON snapshot incrementally instead of materializing all database rows.
export function exportBackup(limit, source = db) {
  const ownsTransaction = !source.isTransaction;
  if (ownsTransaction) source.exec('BEGIN');
  try {
    let bytes = 0;
    let chunk = '';
    const chunks = [];
    function append(text) {
      bytes += Buffer.byteLength(text);
      if (bytes > limit) fail('backup.tooLarge', { limitMb: limit / 1024 / 1024 });
      chunk += text;
      if (chunk.length >= 64 * 1024) {
        chunks.push(chunk);
        chunk = '';
      }
    }

    const metadata = { format: BACKUP_FORMAT, version: BACKUP_VERSION, exportedAt: new Date().toISOString() };
    append(JSON.stringify(metadata).slice(0, -1) + ',"data":{');
    let tableSeparator = '';
    for (const [table, sql] of Object.entries(EXPORT_QUERIES)) {
      append(tableSeparator + JSON.stringify(table) + ':[');
      let rowSeparator = '';
      for (const row of source.prepare(sql).iterate()) {
        append(rowSeparator + JSON.stringify(table === 'meters' ? deserializeMeter(row) : row));
        rowSeparator = ',';
      }
      append(']');
      tableSeparator = ',';
    }
    append(',"contract_documents":[');
    let documentSeparator = '';
    for (const document of exportContractDocuments(source)) {
      append(documentSeparator + JSON.stringify(document));
      documentSeparator = ',';
    }
    append(']}}');
    chunks.push(chunk);
    const json = chunks.join('');
    if (ownsTransaction) source.exec('COMMIT');
    return json;
  } catch (error) {
    if (ownsTransaction && source.isTransaction) source.exec('ROLLBACK');
    throw error;
  }
}

// Every entry must be a plain object, otherwise field access would fail with a server error.
function rowsOf(data, table) {
  const rows = data[table];
  if (!Array.isArray(rows)) fail('backup.tableMissing', { table });
  rows.forEach((row, index) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) fail('backup.rowNotObject', { table, index });
  });
  return rows;
}

function checkIds(rows, table) {
  const seen = new Set();
  for (const row of rows) {
    if (!isId(row.id) || row.id > MAX_RESTORE_ID || seen.has(row.id)) fail('backup.id', { table, id: row.id });
    seen.add(row.id);
  }
}

// Runs the same rules as the API for every row. The restore must not accept what the API refuses.
function checkRows(rows, table, check) {
  for (const row of rows) {
    const error = check(row);
    if (error) fail('backup.row', { table, id: row.id, cause: error });
  }
}

function duplicateObservation(rows, timeZoneOf) {
  const keys = new Set();
  for (const row of rows) {
    const time = chronologyKey(row.read_at, timeZoneOf(row.meter_id));
    const key = `${row.meter_id}|${time}`;
    if (keys.has(key)) return row;
    keys.add(key);
  }
  return null;
}

function checkObservationTimes(rows, table, timeZoneOf) {
  if (duplicateObservation(rows, timeZoneOf)) fail('backup.duplicate', { table });
}

// Assigning a zone changes how legacy wall times compare with UTC timestamps.
// Check the proposed ordering with the same rules as a backup of this property.
export function timeZoneConflict(zone, readings, refills, levels) {
  const timeZoneOf = () => zone;
  return duplicateObservation(readings, timeZoneOf)
    ?? duplicateObservation(levels, timeZoneOf)
    ?? counterConflict(readings, refills, timeZoneOf)?.row;
}

// Version 1 kept the tank on the object and its refills and gauge values on the object.
// Each object's tank goes to its oil meter (the lowest id), which is created when it has none.
export function upgradeV1(body) {
  const data = body.data;
  const isRow = (row) => row !== null && typeof row === 'object' && !Array.isArray(row);
  // Tables that are not lists of rows are passed on unchanged, so parseBackup reports them.
  const rowsOf = (table) => (Array.isArray(data[table]) && data[table].every(isRow) ? data[table] : null);
  const objects = rowsOf('objects');
  const meters = rowsOf('meters');
  const refills = rowsOf('refills');
  const levels = rowsOf('tank_levels');
  if (!objects || !meters || !refills || !levels) {
    return { format: body.format, version: BACKUP_VERSION, data };
  }

  const converted = meters.map((m) => ({ tank_size: null, ...m }));
  const oilOf = new Map();
  const oilByObject = new Map();
  for (const m of converted) {
    if (m.kind !== 'oil') continue;
    const first = oilByObject.get(m.object_id);
    if (!first || m.id < first.id) oilByObject.set(m.object_id, m);
  }
  const tankObjects = new Set([...refills, ...levels].map((row) => row.object_id));
  let nextId = converted.reduce((max, m) => (isId(m.id) && m.id > max ? m.id : max), 0) + 1;
  for (const object of objects) {
    let oil = oilByObject.get(object.id);
    if (!oil && (object.tank_size != null || tankObjects.has(object.id))) {
      oil = { id: nextId++, object_id: object.id, kind: 'oil', name: 'Heizöl', sub_of: null, serial: null, tank_size: null };
      converted.push(oil);
    }
    if (oil) {
      oilOf.set(object.id, oil);
      if (oil.tank_size === null) oil.tank_size = object.tank_size ?? null;
    }
  }
  const toMeter = (row) => {
    const { object_id: objectId, ...rest } = row;
    return { ...rest, meter_id: oilOf.get(objectId)?.id ?? null };
  };
  return {
    format: body.format,
    version: BACKUP_VERSION,
    data: {
      objects: objects.map(({ tank_size: _ignored, ...o }) => o),
      meters: converted,
      readings: data.readings,
      refills: refills.map(toMeter),
      tank_levels: levels.map(toMeter),
    },
  };
}

// Checks every row and every reference before anything is written.
export function parseBackup(input) {
  if (!input || typeof input !== 'object' || input.format !== BACKUP_FORMAT) {
    fail('backup.notBackup');
  }
  const body = input.version === 1 && input.data && typeof input.data === 'object' ? upgradeV1(input) : input;
  if (![2, 3, 4, BACKUP_VERSION].includes(body.version)) fail('backup.version', { version: body.version });
  const data = body.data;
  if (!data || typeof data !== 'object') fail('backup.noData');
  for (const table of TABLES) rowsOf(data, table);

  const objects = data.objects;
  checkIds(objects, 'objects');
  checkRows(objects, 'objects', (o) =>
    nameError(o.name) ?? (o.time_zone == null || validTimeZone(o.time_zone) ? null : problem('time.zoneInvalid')));
  const objectById = new Map(objects.map((o) => [o.id, o]));

  const meters = data.meters;
  checkIds(meters, 'meters');
  const meterById = new Map(meters.map((m) => [m.id, m]));
  checkRows(meters, 'meters', (m) => {
    if (!objectById.has(m.object_id)) return problem('backup.missingRef', { ref: 'object', id: m.object_id });
    if (!METER_KINDS.includes(m.kind)) return problem('meter.kind');
    return (
      nameError(m.name) ??
      serialError(m.serial, m.kind) ??
      tankError(m.tank_size ?? null, m.kind) ??
      tankUnitError(m.tank_unit, m.kind) ??
      densityError(m.tank_density, m.kind) ??
      gasTariffError(m.gasTariff ?? null, m) ??
      utilityTariffError(m.utilityTariff ?? null, m)
    );
  });
  for (const m of meters) {
    if (m.sub_of == null) continue;
    const parent = meterById.get(m.sub_of);
    if (!parent || parent.kind !== 'water' || parent.sub_of != null || parent.object_id !== m.object_id || m.kind !== 'water') {
      fail('backup.row', { table: 'meters', id: m.id, cause: problem('meter.subNeedsWater') });
    }
  }

  const timeZoneOfMeter = (meterId) => objectById.get(meterById.get(meterId).object_id).time_zone;
  const readings = data.readings;
  checkIds(readings, 'readings');
  checkRows(readings, 'readings', (r) => {
    const meter = meterById.get(r.meter_id);
    if (!meter) return problem('backup.missingRef', { ref: 'meter', id: r.meter_id });
    return validateReading(r, meter, Infinity);
  });
  checkObservationTimes(readings, 'readings', timeZoneOfMeter);

  // A tank that is kept has to hold every level already recorded for it, like the API requires.
  const highest = new Map();
  const noteLevel = (meterId, level) => {
    if (Number.isFinite(level)) highest.set(meterId, Math.max(highest.get(meterId) ?? -Infinity, level));
  };
  for (const f of data.refills) noteLevel(f.meter_id, f.level_after);
  for (const r of readings) noteLevel(r.meter_id, r.tank_level);
  for (const l of data.tank_levels) noteLevel(l.meter_id, l.level);
  for (const m of meters) {
    const max = highest.get(m.id);
    if (m.tank_size != null && max != null && m.tank_size < max) {
      fail('backup.row', { table: 'meters', id: m.id, cause: problem('tankSize.belowLevel', { level: max }) });
    }
  }

  const refills = data.refills;
  checkIds(refills, 'refills');
  checkRows(refills, 'refills', (f) => {
    const meter = meterById.get(f.meter_id);
    if (!meter) return problem('backup.missingRef', { ref: 'meter', id: f.meter_id });
    if (!isTankMeter(meter)) return problem('meter.noTank');
    return validateRefill(f, meter.tank_size, Infinity);
  });
  const conflict = counterConflict(readings, refills, timeZoneOfMeter);
  if (conflict) fail('backup.row', { table: conflict.table, id: conflict.row.id, cause: conflict.error });

  const levels = data.tank_levels;
  checkIds(levels, 'tank_levels');
  checkRows(levels, 'tank_levels', (l) => {
    const meter = meterById.get(l.meter_id);
    if (!meter) return problem('backup.missingRef', { ref: 'meter', id: l.meter_id });
    if (!isTankMeter(meter)) return problem('meter.noTank');
    return validateTankLevel(l, meter.tank_size, Infinity);
  });
  checkObservationTimes(levels, 'tank_levels', timeZoneOfMeter);
  if (input.version === 5 || Object.hasOwn(data, 'contract_documents')) {
    validateContractDocuments(rowsOf(data, 'contract_documents'), meterById, () => fail('backup.contractDocument'));
  }

  return data;
}

// The regular write routes compare each value with earlier and later readings and refills.
// Events at the same instant are unordered because legacy data records only the minute.
function counterConflict(readings, refills, timeZoneOf) {
  const byMeter = new Map();
  function add(row, date, table) {
    const item = { row, at: chronologyKey(date, timeZoneOf(row.meter_id)), table };
    const series = byMeter.get(row.meter_id);
    if (series) series.push(item);
    else byMeter.set(row.meter_id, [item]);
  }
  for (const row of readings) add(row, row.read_at, 'readings');
  for (const row of refills) {
    if (row.meter != null) add(row, row.filled_at, 'refills');
  }
  for (const series of byMeter.values()) {
    series.sort((left, right) => left.at - right.at);
    let at;
    let previous = null;
    let maximum = null;
    for (const item of series) {
      if (item.at !== at) {
        previous = maximum ?? previous;
        maximum = null;
        at = item.at;
      }
      const error = neighbourError(previous, null, item.row.meter);
      if (error) return { table: item.table, row: item.row, error };
      if (!maximum || item.row.meter > maximum.meter) maximum = item.row;
    }
  }
  return null;
}

function counts(data) {
  return {
    objects: data.objects,
    meters: data.meters,
    readings: data.readings,
    refills: data.refills,
    tankLevels: data.tank_levels,
    contractDocuments: data.contract_documents,
  };
}

function countBackupRows(data) {
  return counts(Object.fromEntries([...TABLES, 'contract_documents'].map((table) => [table, data[table]?.length ?? 0])));
}

// Bind a short lived review to the exact upload, principal, current ledger and grants.
// The export has stable row order. Skip only its changing metadata, including exportedAt.
const previewKey = randomBytes(32);
const previewLifetime = 15 * 60_000;

function reviewSignature(snapshot, review, expires) {
  const hmac = createHmac('sha256', previewKey)
    .update(JSON.stringify([expires, review.userId, review.digest, dataGeneration()]))
    .update(snapshot.slice(snapshot.indexOf(',"data":')));
  let grants = 0;
  for (const row of db.prepare('SELECT object_id, user_id, role FROM object_access ORDER BY object_id, user_id').iterate()) {
    hmac.update(JSON.stringify(row));
    grants++;
  }
  return { grants, signature: hmac.digest('hex') };
}

function reviewCounts(data) {
  const tariffs = data.meters.filter((m) => m.gasTariff != null || m.utilityTariff != null).length;
  return { ...countBackupRows(data), tariffs };
}

export function previewBackup(body, limit, review) {
  const incoming = reviewCounts(parseBackup(body));
  db.exec('BEGIN');
  try {
    const snapshot = exportBackup(limit);
    const expires = Date.now() + previewLifetime;
    const { signature, grants } = reviewSignature(snapshot, review, expires);
    const current = reviewCounts(JSON.parse(snapshot).data);
    return { incoming, current, version: body.version, grants, previewId: expires + '.' + signature };
  } finally {
    db.exec('ROLLBACK');
  }
}

function checkPreview(snapshot, review) {
  const match = /^(\d{13})\.([a-f0-9]{64})$/.exec(review.previewId ?? '');
  if (!match || Number(match[1]) <= Date.now()) fail('backup.previewChanged');
  const { signature } = reviewSignature(snapshot, review, Number(match[1]));
  if (!timingSafeEqual(Buffer.from(signature), Buffer.from(match[2]))) fail('backup.previewChanged');
}

// Replace only ledger data. The previous snapshot and new generation commit with the replacement.
export function restoreBackup(body, limit, generation, review, onRestore) {
  const data = parseBackup(body);
  const insertObject = db.prepare('INSERT INTO objects (id, name, time_zone) VALUES (?, ?, ?)');
  const insertMeter = db.prepare(
    'INSERT INTO meters (id, object_id, kind, name, sub_of, serial, tank_size, tank_unit, tank_density, gas_tariff, utility_tariff) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const insertReading = db.prepare(
    'INSERT INTO readings (id, meter_id, read_at, meter, tank_level, note) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const insertRefill = db.prepare(
    'INSERT INTO refills (id, meter_id, filled_at, meter, liters, total_eur, currency, level_after, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const insertLevel = db.prepare('INSERT INTO tank_levels (id, meter_id, read_at, level, note) VALUES (?, ?, ?, ?, ?)');

  db.exec('BEGIN IMMEDIATE');
  try {
    if (generation !== dataGeneration()) fail('data.stale');
    const recovery = exportBackup(limit);
    checkPreview(recovery, review);
    // Previous releases could store data the current importer rightly refuses.
    // Abort the replacement unless the automatic recovery file can be restored.
    try {
      parseBackup(JSON.parse(recovery));
    } catch (error) {
      if (!(error instanceof BackupError)) throw error;
      fail('backup.recoveryInvalid', { cause: problem(error.code, error.params) });
    }
    onRestore();
    db.exec('DELETE FROM readings; DELETE FROM refills; DELETE FROM tank_levels; DELETE FROM meters; DELETE FROM objects;');
    db.exec("DELETE FROM sqlite_sequence WHERE name IN ('readings', 'refills', 'tank_levels', 'meters', 'objects')");
    for (const o of data.objects) insertObject.run(o.id, o.name.trim(), o.time_zone ?? null);
    // Garden meters point at their water meter, so parents go first.
    const meters = [...data.meters.filter((m) => m.sub_of == null), ...data.meters.filter((m) => m.sub_of != null)];
    for (const m of meters) {
      insertMeter.run(
        m.id,
        m.object_id,
        m.kind,
        m.name.trim(),
        m.sub_of ?? null,
        m.serial?.trim() || null,
        m.tank_size ?? null,
        m.tank_unit ?? 'l',
        m.tank_density ?? null,
        m.gasTariff == null ? null : JSON.stringify(m.gasTariff),
        serializeUtilityTariff(m.utilityTariff),
      );
    }
    for (const r of data.readings) {
      insertReading.run(r.id, r.meter_id, r.read_at, r.meter, r.tank_level ?? null, r.note ?? '');
    }
    for (const f of data.refills) {
      insertRefill.run(f.id, f.meter_id, f.filled_at, f.meter ?? null, f.liters, f.total_eur ?? null, f.currency ?? null, f.level_after ?? null, f.note ?? '');
    }
    for (const l of data.tank_levels) insertLevel.run(l.id, l.meter_id, l.read_at, l.level, l.note ?? '');
    restoreContractDocuments(data.contract_documents ?? []);
    recordRestore(recovery);
    db.exec('COMMIT');
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK');
    if (err instanceof BackupError) throw err;
    console.error(err);
    throw new BackupError('backup.failed');
  }

  return countBackupRows(data);
}
