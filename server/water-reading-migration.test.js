import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { applyWaterReadingPlan, previewWaterReadings } from './water-reading-migration.js';

function fixture(t, { legacy = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'water-reading-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const dbPath = join(directory, 'source.db');
  const backupPath = join(directory, 'original.db');
  const db = new DatabaseSync(dbPath);
  t.after(() => db.close());
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE objects (id INTEGER PRIMARY KEY, name TEXT ${legacy ? '' : ',time_zone TEXT'});
    CREATE TABLE meters (id INTEGER PRIMARY KEY, name TEXT, object_id INTEGER, kind TEXT);
    CREATE TABLE readings (
      id INTEGER PRIMARY KEY, meter_id INTEGER, read_at TEXT, meter REAL, note TEXT,
      UNIQUE(meter_id, read_at)
    );
    INSERT INTO objects (id, name) VALUES (1, 'Reference');
    INSERT INTO meters VALUES (5, 'Main water', 1, 'water'), (6, 'Oil', 1, 'oil');
    INSERT INTO readings VALUES
      (10, 5, '2026-10-25T00:30Z', 716.082, 'original'),
      (11, 5, '2026-10-25T01:30Z', 716.613, 'original'),
      (12, 5, '2026-10-26T01:30Z', 719081, 'unit review'),
      (13, 5, '2026-10-27T01:30Z', 719300, ''),
      (14, 6, '2026-10-25T00:30Z', 160000, '');
  `);
  if (!legacy) db.exec(`
    UPDATE objects SET time_zone = 'Europe/Berlin';
    CREATE TABLE backup_state (id INTEGER PRIMARY KEY, generation TEXT, recovery TEXT);
    INSERT INTO backup_state VALUES (1, 'original', 'prior recovery');
  `);
  const reads = (target = db) => target.prepare('SELECT meter FROM readings ORDER BY id').all().map(({ meter }) => meter);
  return { db, dbPath, backupPath, reads };
}

test('preview suggests scaling an implausible suffix, leaves valid decimals alone and never writes', (t) => {
  const { dbPath, reads } = fixture(t);
  const review = previewWaterReadings(dbPath);
  assert.equal(review.metersWithReadings, 1);
  assert.equal(review.readings, 4);
  assert.deepEqual(review.suggestedPlan, [
    { id: 12, meterId: 5, expected: 719081, corrected: 719.081, readAt: '2026-10-26T01:30Z' },
    { id: 13, meterId: 5, expected: 719300, corrected: 719.3, readAt: '2026-10-27T01:30Z' },
  ]);
  assert.equal(review.issues[0].dailyRate, 718364.387);
  assert.deepEqual(reads(), [716.082, 716.613, 719081, 719300, 160000]);
});

test('large water reviews require a new approval for the remaining batch and reject changed proposals', async (t) => {
  const { db, dbPath, backupPath } = fixture(t);
  db.exec("DELETE FROM readings; INSERT INTO readings VALUES (1, 5, '2020-01-01T00:00Z', 810, '')");
  const insert = db.prepare("INSERT INTO readings VALUES (?, 5, ?, ?, '')");
  for (let day = 1; day <= 501; day++) {
    const date = new Date(Date.UTC(2020, 0, day + 1)).toISOString().slice(0, 16) + 'Z';
    insert.run(day + 1, date, 810000 + day);
  }
  const review = () => previewWaterReadings(dbPath).suggestedPlan;
  const apply = (plan, path) => applyWaterReadingPlan(dbPath, plan, path, { approve: () => 1 });
  const all = review();
  assert.equal(all.length, 501);
  await assert.rejects(apply(all, backupPath), { code: 'waterMigration.planInvalid' });
  assert.equal(existsSync(backupPath), false);
  assert.equal((await apply(all.slice(0, 500), backupPath)).corrected, 500);
  assert.ok(existsSync(backupPath));
  const remaining = review();
  assert.deepEqual(remaining, [all[500]]);
  db.prepare('UPDATE readings SET meter = ? WHERE id = ?').run(810502, remaining[0].id);
  const secondBackup = backupPath + '.second';
  await assert.rejects(apply(remaining, secondBackup), { code: 'waterMigration.reviewChanged' });
  assert.equal(existsSync(secondBackup), false);
  assert.equal((await apply(review(), secondBackup)).corrected, 1);
  assert.deepEqual(review(), []);
});

test('one-minute rates are reviewed without proposing a unit conversion', (t) => {
  const { db, dbPath } = fixture(t);
  db.exec(`
    DELETE FROM readings WHERE id IN (12, 13);
    INSERT INTO readings VALUES (12, 5, '2026-10-25T01:31Z', 720.085, '');
  `);
  const review = previewWaterReadings(dbPath, 5);
  assert.deepEqual(review.suggestedPlan, []);
  assert.deepEqual(review.issues[0].reasons, ['short-interval', 'high-daily-rate']);
  assert.ok(Math.abs(review.issues[0].dailyRate - 4999.68) < 1e-8);
  assert.deepEqual(previewWaterReadings(dbPath, 6).issues, []);
});

test('apply keeps a verified WAL-safe backup, audits the change, and rotates the generation', async (t) => {
  const { db, dbPath, backupPath, reads } = fixture(t);
  const { suggestedPlan } = previewWaterReadings(dbPath);
  assert.deepEqual(await applyWaterReadingPlan(dbPath, suggestedPlan, backupPath), { corrected: 2, backup: backupPath });
  assert.deepEqual(reads(), [716.082, 716.613, 719.081, 719.3, 160000]);
  const { generation, recovery } = db.prepare('SELECT generation, recovery FROM backup_state').get();
  assert.notEqual(generation, 'original');
  assert.equal(recovery, 'prior recovery');
  assert.equal(db.prepare('SELECT old_note FROM reading_corrections WHERE reading_id = 12').get().old_note, 'unit review');
  const snapshot = new DatabaseSync(backupPath, { readOnly: true });
  try {
    assert.equal(snapshot.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual(reads(snapshot), [716.082, 716.613, 719081, 719300, 160000]);
    assert.equal(snapshot.prepare('SELECT generation FROM backup_state').get().generation, 'original');
  } finally {
    snapshot.close();
  }
});

test('apply aborts an outdated, non-water, or invalid plan before writing a backup', async (t) => {
  const { dbPath, backupPath, reads } = fixture(t);
  const { suggestedPlan } = previewWaterReadings(dbPath);
  await assert.rejects(applyWaterReadingPlan(dbPath, [{ ...suggestedPlan[0], expected: 900000 }], backupPath), /has changed/);
  await assert.rejects(applyWaterReadingPlan(dbPath, [{
    id: 14, meterId: 6, readAt: '2026-10-25T00:30Z', expected: 160000, corrected: 160,
  }], backupPath), /do not belong to water meter/);
  await assert.rejects(applyWaterReadingPlan(dbPath, [{ ...suggestedPlan[0], corrected: 715 }], backupPath), /decreasing values/);
  assert.equal(existsSync(backupPath), false);
  assert.equal(reads()[2], 719081);
});

test('apply preserves an existing backup and works on an older database without timezone or generation columns', async (t) => {
  const { dbPath, backupPath, reads } = fixture(t, { legacy: true });
  const { suggestedPlan } = previewWaterReadings(dbPath);
  writeFileSync(backupPath, 'keep');
  await assert.rejects(applyWaterReadingPlan(dbPath, suggestedPlan, backupPath), /EEXIST/);
  assert.equal(reads()[2], 719081);
  await applyWaterReadingPlan(dbPath, suggestedPlan, backupPath + '.new');
  assert.equal(reads()[2], 719.081);
});


test('a session or generation check after the snapshot can cancel all writes', async (t) => {
  const { db, dbPath, backupPath, reads } = fixture(t);
  const { suggestedPlan } = previewWaterReadings(dbPath);
  await assert.rejects(applyWaterReadingPlan(dbPath, suggestedPlan, backupPath, {
    approve() { throw new Error('Review authorization expired'); },
  }), /authorization expired/);
  assert.equal(existsSync(backupPath), false);
  assert.equal(reads()[2], 719081);
  assert.equal(db.prepare('SELECT generation FROM backup_state').get().generation, 'original');
});
