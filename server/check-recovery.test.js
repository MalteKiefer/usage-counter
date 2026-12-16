import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = mkdtempSync(join(tmpdir(), 'usage-check-'));
const script = fileURLToPath(new URL('./check-recovery.js', import.meta.url));
const file = join(root, 'snapshot #1.db');
process.env.DB_PATH = file;
await import('./backup.js');
const { db } = await import('./db.js');
db.exec(`
  INSERT INTO objects (name) VALUES ('private-name');
  INSERT INTO users (issuer, sub, email, name) VALUES ('test', 'abc', 'test@example.org', 'Test');
  INSERT INTO sessions VALUES ('synthetic-session-hash', 1, 10);
`);
db.close();
after(() => rmSync(root, { force: true, recursive: true }));

function command(...args) {
  return spawnSync(process.execPath, [script, ...args], {
    env: { DB_PATH: join(root, 'must-remain-absent.db'), NODE_NO_WARNINGS: '1' }, encoding: 'utf8',
  });
}

test('checks a standalone WAL format snapshot without writing sidecars, opening DB_PATH or printing records', () => {
  const original = readFileSync(file);
  const result = command('--db', file);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, /private-name|example.org|synthetic-session|snapshot #1/);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.integrity, 'ok');
  assert.equal(report.foreignKeys, 'ok');
  assert.equal(report.counts.objects, 1);
  assert.equal(report.counts.sessions, 1);
  assert.equal(report.counts.contract_documents, 0);
  assert.deepEqual(readFileSync(file), original);
  assert.deepEqual(readdirSync(root), ['snapshot #1.db']);
});

test('requires a self-contained snapshot and reports only the failing check', () => {
  assert.equal(command().status, 2);
  function fails(path, check) {
    const result = command('--db', path);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.deepEqual(JSON.parse(result.stderr), { ok: false, check });
  }
  writeFileSync(file + '-wal', 'synthetic');
  fails(file, 'snapshot_sidecars');
  const other = join(root, 'other.db');
  fails(other, 'unreadable_snapshot');
  const copy = new DatabaseSync(other);
  copy.exec('CREATE TABLE parent (id INTEGER PRIMARY KEY); CREATE TABLE child (id REFERENCES parent)');
  copy.close();
  fails(other, 'snapshot_schema');
  const incomplete = new DatabaseSync(other);
  incomplete.exec('PRAGMA foreign_keys = OFF; INSERT INTO child VALUES (1)');
  incomplete.close();
  fails(other, 'foreign_key_check');
  writeFileSync(other, 'unreadable snapshot');
  fails(other, 'unreadable_snapshot');
});
