import assert from 'node:assert/strict';
import { chmodSync, linkSync, lstatSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'usage-snapshot-'));
process.env.DB_PATH = join(root, 'test.db');
process.env.BACKUP_LIMIT_MB = '1';
const { createSnapshot, readSnapshotLedger } = await import('./b2-snapshot.js');
const { parseBackup } = await import('./backup.js');
const { db } = await import('./db.js');
const { readVerifiedSnapshot } = await import('./check-recovery.js');
const stage = () => mkdtempSync(join(root, 'stage-'));

async function snapshotBytes(path) {
  const file = await open(path, 'r');
  try {
    assert.equal((await file.stat()).mode & 0o777, 0o600);
    return await file.readFile();
  } finally {
    await file.close();
  }
}

after(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

db.exec(`
    PRAGMA wal_autocheckpoint = 0;
    INSERT INTO objects (id, name) VALUES (1, 'House');
    INSERT INTO meters (id, object_id, kind, name) VALUES (1, 1, 'water', 'Water');
    INSERT INTO readings (meter_id, read_at, meter) VALUES (1, '2026-01-10T09:00', 42);
    INSERT INTO users (id, issuer, sub, email, name) VALUES (1, 'example', 'abc', 'test@example.org', 'Test');
    INSERT INTO object_access VALUES (1, 1, 'manager');
    INSERT INTO sessions VALUES ('synthetic-session-hash', 1, 10);
    INSERT INTO login_states (state, nonce, verifier, created_at) VALUES ('state', 'nonce', 'synthetic-verifier', 10);
`);

test('captures committed WAL records, removes login material and previews the snapshot ledger only', async () => {
  const directory = stage();
  const pdf = Buffer.from('%PDF-1.7\nSynthetic snapshot fixture\n%%EOF\n');
  db.prepare('INSERT INTO contract_documents VALUES (?, ?, ?)').run(1, '2026-12-11T10:00:00.000Z', pdf);
  assert.ok(lstatSync(process.env.DB_PATH + '-wal').size > 0);
  db.exec("BEGIN; UPDATE objects SET name = 'Uncommitted'");
  const path = join(directory, 'usage.db');
  try {
    assert.equal(await createSnapshot(directory), path);
    assert.equal(db.prepare('SELECT name FROM objects').get().name, 'Uncommitted');
  } finally {
    db.exec('ROLLBACK');
  }
  assert.deepEqual(readdirSync(directory), ['usage.db']);
  const bytes = await snapshotBytes(path);
  assert.ok(!bytes.includes('synthetic-session-hash'));
  assert.ok(!bytes.includes('synthetic-verifier'));
  const counts = readVerifiedSnapshot(path);
  assert.equal(counts.sessions, 0);
  assert.equal(counts.login_states, 0);
  assert.equal(counts.users, 1);
  assert.equal(counts.object_access, 1);
  assert.equal(counts.contract_documents, 1);
  assert.equal(db.prepare('SELECT token_hash FROM sessions').get().token_hash, 'synthetic-session-hash');
  assert.equal(db.prepare('SELECT verifier FROM login_states').get().verifier, 'synthetic-verifier');

  db.exec("UPDATE objects SET name = 'Changed'; DELETE FROM contract_documents");
  const json = readSnapshotLedger(directory);
  const backup = JSON.parse(json);
  parseBackup(backup);
  assert.equal(backup.data.objects[0].name, 'House');
  assert.equal(backup.data.readings[0].meter, 42);
  assert.equal(backup.data.contract_documents[0].pdf_base64, pdf.toString('base64'));
  assert.ok(!json.includes('test@example.org'));
  assert.ok(!Object.hasOwn(backup.data, 'object_access'));
  assert.equal(db.prepare('SELECT name FROM objects').get().name, 'Changed');
  assert.deepEqual(await snapshotBytes(path), bytes);
  assert.deepEqual(readdirSync(directory), ['usage.db']);
});

test('refuses nonprivate directories, preexisting files, links and unexpected sidecars', async () => {
  const directory = stage();
  const path = join(directory, 'usage.db');
  chmodSync(directory, 0o750);
  await assert.rejects(createSnapshot(directory), /private snapshot directory/);
  chmodSync(directory, 0o700);
  symlinkSync(process.env.DB_PATH, path);
  await assert.rejects(createSnapshot(directory), /empty/);
  assert.throws(() => readSnapshotLedger(directory), /private snapshot file/);
  rmSync(path);
  await createSnapshot(directory);
  await assert.rejects(createSnapshot(directory), /empty/);
  const other = join(root, 'duplicate');
  linkSync(path, other);
  assert.throws(() => readSnapshotLedger(directory), /private snapshot file/);
  rmSync(other);
  chmodSync(path, 0o644);
  assert.throws(() => readSnapshotLedger(directory), /private snapshot file/);
  chmodSync(path, 0o600);
  writeFileSync(path + '-wal', '');
  assert.throws(() => readSnapshotLedger(directory), /private snapshot file/);
});

test('applies the configured JSON bound and rejects broken references before preview', async () => {
  const directory = stage();
  const path = await createSnapshot(directory);
  const copy = new DatabaseSync(path);
  try {
    copy.prepare('INSERT OR REPLACE INTO contract_documents VALUES (?, ?, ?)').run(1, '2026-12-11T10:00:00.000Z', Buffer.alloc(800_000));
    assert.throws(() => readSnapshotLedger(directory), { code: 'backup.tooLarge' });
    copy.exec('PRAGMA foreign_keys = OFF; UPDATE meters SET object_id = 9999');
    assert.throws(() => readSnapshotLedger(directory), /foreign_key_check/);
  } finally {
    copy.close();
  }
});

test('a verification failure leaves no uploadable database or journal', async () => {
  const directory = stage();
  db.exec('PRAGMA foreign_keys = OFF; UPDATE meters SET object_id = 9999');
  try {
    await assert.rejects(createSnapshot(directory), /foreign_key_check/);
    assert.deepEqual(readdirSync(directory), []);
  } finally {
    db.exec('UPDATE meters SET object_id = 1; PRAGMA foreign_keys = ON');
  }
});
