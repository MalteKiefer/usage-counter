import { randomUUID } from 'node:crypto';
import { chmodSync, linkSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { chronologyKey } from '../src/lib/time.js';
import { MAX_WATER_CORRECTIONS } from '../src/lib/water.js';
import { DATE_TIME, isId, isNumber, isRealDateTime } from './validation.js';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const REVIEW_RATE_M3_PER_DAY = 100;
const REVIEW_JUMP_M3 = 1_000;
const HELP = `Usage:
  node server/water-reading-migration.js --db PATH [--meter ID]
  node server/water-reading-migration.js --db PATH --apply PLAN.json --backup NEW.db

The preview is read-only. Review each suggested correction against the meter before
saving the approved plan. Each plan row is {id, meterId, readAt, expected, corrected}
and all values use cubic metres. The apply operation creates a verified SQLite snapshot.
The database path can also be supplied as DB_PATH.`;

function waterSeries(db, meterId = null) {
  const hasTimeZone = db.prepare("SELECT name FROM pragma_table_info('objects') WHERE name = 'time_zone'").get();
  const result = db.prepare(`
    SELECT r.id, r.meter_id AS meterId, r.read_at AS readAt, r.meter AS value, r.note,
           m.name AS meterName, m.object_id AS objectId, o.name AS objectName,
           ${hasTimeZone ? 'o.time_zone' : 'NULL'} AS timeZone
    FROM readings r JOIN meters m ON m.id = r.meter_id JOIN objects o ON o.id = m.object_id
    WHERE m.kind = 'water' AND (? IS NULL OR m.id = ?) ORDER BY m.id, r.id
  `).iterate(meterId, meterId);
  const series = new Map();
  for (const row of result) {
    if (!series.has(row.meterId)) series.set(row.meterId, []);
    const validDate = DATE_TIME.test(row.readAt) && isRealDateTime(row.readAt);
    series.get(row.meterId).push({ ...row, time: validDate ? chronologyKey(row.readAt, row.timeZone) : NaN });
  }
  for (const rows of series.values()) {
    rows.sort((a, b) => (a.time || 0) - (b.time || 0) || a.id - b.id);
  }
  return series;
}

function scaleCandidate(row, before, previousValue, after) {
  if (!before || !Number.isInteger(row.value) || previousValue <= 0 ||
    row.value - previousValue < REVIEW_JUMP_M3 || row.value / previousValue < 100) return null;
  const corrected = row.value / 1_000;
  const days = (row.time - before.time) / DAY_MS;
  if (!(days > 0) || corrected < previousValue || corrected - previousValue > Math.max(25, 20 * days) ||
    (after && corrected > after.value)) return null;
  return { id: row.id, meterId: row.meterId, readAt: row.readAt, expected: row.value, corrected };
}

export function inspectWaterReadings(db, meterId = null) {
  const series = waterSeries(db, meterId);
  const issues = [];
  const suggestedPlan = [];
  for (const rows of series.values()) {
    const proposed = new Map();
    for (const [index, row] of rows.entries()) {
      const before = rows[index - 1];
      const interval = before ? row.time - before.time : null;
      const change = before ? row.value - before.value : null;
      const rate = interval > 0 ? change * DAY_MS / interval : null;
      const proposal = scaleCandidate(row, before, before ? proposed.get(before.id) ?? before.value : null, rows[index + 1]);
      const reasons = [];
      if (!Number.isFinite(row.time)) reasons.push('invalid-timestamp');
      if (interval === 0) reasons.push('duplicate-time');
      if (change < 0) reasons.push('counter-decrease');
      if (interval > 0 && interval < HOUR_MS && change > 0) reasons.push('short-interval');
      if (rate >= REVIEW_RATE_M3_PER_DAY) reasons.push('high-daily-rate');
      if (proposal) {
        reasons.push('possible-litres-stored-as-cubic-metres');
        proposed.set(row.id, proposal.corrected);
        suggestedPlan.push(proposal);
      }
      if (reasons.length) issues.push({
        id: row.id, meterId: row.meterId, meterName: row.meterName, objectId: row.objectId, objectName: row.objectName,
        timeZone: row.timeZone, readAt: row.readAt, value: row.value,
        previousReadAt: before?.readAt ?? null, previousValue: before?.value ?? null,
        intervalMinutes: Number.isFinite(interval) ? interval / 60_000 : null,
        dailyRate: Number.isFinite(rate) ? rate : null, reasons,
      });
    }
  }
  return {
    metersWithReadings: series.size,
    readings: [...series.values()].reduce((count, rows) => count + rows.length, 0),
    issues, suggestedPlan,
  };
}

export function previewWaterReadings(path, meterId = null) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return inspectWaterReadings(db, meterId);
  } finally {
    db.close();
  }
}

export class WaterMigrationError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const planFields = ['id', 'meterId', 'readAt', 'expected', 'corrected'];

function checkApproval(db, plan) {
  const eligible = new Map(inspectWaterReadings(db).suggestedPlan.map((row) => [row.id, row]));
  if (!plan.every((row) => {
    const proposal = eligible.get(row.id);
    return proposal && planFields.every((field) => row[field] === proposal[field]);
  })) throw new WaterMigrationError('waterMigration.reviewChanged', 'A proposed water reading changed since review.');
}

function checkPlan(plan) {
  if (!Array.isArray(plan) || !plan.length) {
    throw new WaterMigrationError('waterMigration.planInvalid', 'The plan must be a non-empty JSON array.');
  }
  const ids = new Set();
  for (const row of plan) {
    if (!isId(row?.id) || !isId(row.meterId) || typeof row.readAt !== 'string' ||
      !DATE_TIME.test(row.readAt) || !isRealDateTime(row.readAt) ||
      !isNumber(row.expected) || row.expected < 0 || !isNumber(row.corrected) ||
      row.corrected < 0 || row.expected === row.corrected || ids.has(row.id)) {
      throw new WaterMigrationError('waterMigration.planInvalid', 'Plan entries require distinct reading IDs, matching meter IDs and timestamps, and two different nonnegative numeric values.');
    }
    ids.add(row.id);
  }
}

function verifySeries(db, plan) {
  const relevant = new Map();
  for (const row of plan) {
    if (!relevant.has(row.meterId)) relevant.set(row.meterId, new Map());
    relevant.get(row.meterId).set(row.id, row);
  }
  for (const [meterId, edits] of relevant) {
    const rows = waterSeries(db, meterId).get(meterId) ?? [];
    let prior;
    for (const row of rows) {
      const edit = edits.get(row.id);
      if (edit && (edit.readAt !== row.readAt || edit.expected !== row.value)) {
        throw new WaterMigrationError('waterMigration.reviewChanged', `Reading ${row.id} has changed since review. Preview again.`);
      }
      const value = edit?.corrected ?? row.value;
      if (!Number.isFinite(row.time) || !isNumber(value) || value < 0 ||
        (prior && (row.time <= prior.time || value < prior.value))) {
        throw new WaterMigrationError('waterMigration.reviewChanged', `Water meter ${meterId} has invalid chronology or decreasing values near reading ${row.id} after applying the plan.`);
      }
      if (edit) edits.delete(row.id);
      prior = { time: row.time, value };
    }
    if (edits.size) throw new WaterMigrationError('waterMigration.reviewChanged', `Plan readings do not belong to water meter ${meterId} or no longer exist.`);
  }
}

// The write transaction reserves the source while a separate read-only connection takes a WAL-safe snapshot.
async function saveSnapshot(source, destination, approve) {
  const dir = mkdtempSync(join(dirname(destination), '.water-reading-backup-'));
  const temporary = join(dir, 'snapshot.db');
  try {
    const reader = new DatabaseSync(source, { readOnly: true });
    try {
      await backup(reader, temporary);
    } finally {
      reader.close();
    }
    chmodSync(temporary, 0o600);
    const snapshot = new DatabaseSync(temporary, { readOnly: true });
    try {
      const integrity = snapshot.prepare('PRAGMA integrity_check').all();
      if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok') {
        throw new Error('The pre-migration SQLite snapshot failed its integrity check.');
      }
    } finally {
      snapshot.close();
    }
    const actorId = approve?.() ?? null;
    linkSync(temporary, destination);
    return actorId;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function applyWaterReadingPlan(path, plan, destination, { approve } = {}) {
  checkPlan(plan);
  if (approve && (plan.length > MAX_WATER_CORRECTIONS || plan.some((row) => Object.keys(row).length !== planFields.length))) {
    throw new WaterMigrationError('waterMigration.planInvalid', `Select between 1 and ${MAX_WATER_CORRECTIONS} proposed corrections.`);
  }
  // Opening the source read-only first prevents accidentally creating a new file from a mistyped path.
  const source = new DatabaseSync(path, { readOnly: true });
  source.close();
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE;');
    if (approve) checkApproval(db, plan);
    verifySeries(db, plan);
    const actorId = await saveSnapshot(path, destination, approve);
    db.exec(`CREATE TABLE IF NOT EXISTS reading_corrections (
      id INTEGER PRIMARY KEY,
      reading_id INTEGER NOT NULL,
      object_id INTEGER NOT NULL,
      changed_at INTEGER NOT NULL,
      user_id INTEGER,
      old_value REAL NOT NULL,
      new_value REAL NOT NULL,
      old_note TEXT NOT NULL,
      new_note TEXT NOT NULL
    )`);
    const update = db.prepare('UPDATE readings SET meter = ? WHERE id = ? AND meter_id = ? AND read_at = ? AND meter = ?');
    const audit = db.prepare(`
      INSERT INTO reading_corrections (reading_id, object_id, changed_at, user_id, old_value, new_value, old_note, new_note)
      SELECT r.id, m.object_id, ?, ?, ?, ?, r.note, r.note FROM readings r JOIN meters m ON m.id = r.meter_id WHERE r.id = ?
    `);
    for (const row of plan) {
      if (update.run(row.corrected, row.id, row.meterId, row.readAt, row.expected).changes !== 1) {
        throw new Error(`Reading ${row.id} did not match the reviewed plan.`);
      }
      audit.run(Date.now(), actorId, row.expected, row.corrected, row.id);
    }
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'backup_state' AND type = 'table'").get()) {
      db.prepare('UPDATE backup_state SET generation = ? WHERE id = 1').run(randomUUID());
    }
    db.exec('COMMIT');
    return { corrected: plan.length, backup: destination };
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
    db.close();
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    db: { type: 'string' }, meter: { type: 'string' }, apply: { type: 'string' },
    backup: { type: 'string' }, help: { type: 'boolean' },
  } });
  if (values.help) return console.log(HELP);
  const source = values.db ?? process.env.DB_PATH;
  const meterId = values.meter === undefined ? null : Number(values.meter);
  if (!source || (meterId != null && !isId(meterId)) || (values.apply && !values.backup) ||
    (values.backup && !values.apply) || (values.apply && meterId != null)) throw new Error(HELP);
  const path = resolve(source);
  const result = values.apply ? await applyWaterReadingPlan(
    path, JSON.parse(readFileSync(values.apply, 'utf8')), resolve(values.backup),
  ) : previewWaterReadings(path, meterId);
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
