import { lstatSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { exportBackup } from './backup.js';
import { readVerifiedSnapshot } from './check-recovery.js';
import { config } from './config.js';

function snapshotPath(directory, existing) {
  const root = resolve(directory);
  const info = lstatSync(root);
  const uid = process.geteuid?.();
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o777) !== 0o700) {
    throw new Error('Expected a private snapshot directory');
  }
  const names = readdirSync(root);
  const path = join(root, 'usage.db');
  if (existing) {
    const file = lstatSync(path);
    if (names.length !== 1 || !file.isFile() || file.nlink !== 1 || file.uid !== uid || (file.mode & 0o777) !== 0o600) {
      throw new Error('Expected one private snapshot file');
    }
  } else if (names.length) {
    throw new Error('Snapshot directory must be empty');
  }
  return path;
}

export async function createSnapshot(directory) {
  const path = snapshotPath(directory, false);
  if (!config.dbPath || config.dbPath === ':memory:') throw new Error('Snapshots require a disk database');
  writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
  try {
    // Pin one committed view, including the WAL, without sharing the app connection.
    const source = new DatabaseSync(config.dbPath, { readOnly: true });
    try {
      source.exec('BEGIN; SELECT 1 FROM sqlite_schema LIMIT 1');
      await backup(source, path);
    } finally {
      source.close();
    }

    // Only the private copy is changed. Remove transient credentials and rebuild
    // the file so deleted records cannot survive in free pages or the WAL.
    const copy = new DatabaseSync(path);
    try {
      copy.exec(`
        PRAGMA trusted_schema = OFF;
        PRAGMA journal_mode = DELETE;
        PRAGMA secure_delete = ON;
        BEGIN;
        DELETE FROM sessions;
        DELETE FROM login_states;
        COMMIT;
        VACUUM;
      `);
    } finally {
      copy.close();
    }
    const counts = readVerifiedSnapshot(snapshotPath(directory, true));
    if (counts.sessions || counts.login_states) throw new Error('Snapshot contains transient authentication data');
    return path;
  } catch (error) {
    for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(path + suffix, { force: true });
    throw error;
  }
}

// Only ledger data can enter the existing restore preview. Accounts, grants,
// login sessions and the running database stay untouched.
export function readSnapshotLedger(directory) {
  return readVerifiedSnapshot(snapshotPath(directory, true), (source) =>
    exportBackup(config.backupLimitMb * 1024 * 1024, source));
}
