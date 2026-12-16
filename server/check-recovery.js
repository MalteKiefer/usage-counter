import { lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

// Keep this module independent of app startup, migrations and the configured DB_PATH.
const tables = [
  'objects', 'meters', 'readings', 'refills', 'tank_levels', 'contract_documents',
  'users', 'object_access', 'disabled_accounts', 'access_audit', 'sessions',
  'login_states', 'settings', 'backup_state',
];

class RecoveryError extends Error {}

export function readVerifiedSnapshot(path, inspect = (_, counts) => counts) {
  const file = resolve(path);
  const info = lstatSync(file);
  if (!info.isFile() || !info.size || info.nlink !== 1) throw new RecoveryError('snapshot_file');
  // immutable=1 neither creates sidecars nor reads outstanding journal entries.
  // Require a self-contained offline copy so no committed WAL records are skipped.
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (lstatSync(file + suffix, { throwIfNoEntry: false })) throw new RecoveryError('snapshot_sidecars');
  }
  const source = new DatabaseSync(pathToFileURL(file).href + '?immutable=1', { readOnly: true });
  try {
    source.exec('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON; BEGIN');
    if (source.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok') {
      throw new RecoveryError('integrity_check');
    }
    if (source.prepare('PRAGMA foreign_key_check').get()) throw new RecoveryError('foreign_key_check');
    const table = source.prepare("SELECT 1 FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name = ?");
    const counts = {};
    for (const name of tables) {
      if (!table.get(name)) throw new RecoveryError('snapshot_schema');
      counts[name] = source.prepare(`SELECT count(*) AS total FROM main.${name}`).get().total;
    }
    return inspect(source, counts);
  } finally {
    source.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 4 || process.argv[2] !== '--db' || !process.argv[3]) {
    console.error('Usage: node server/check-recovery.js --db /isolated/usage.db');
    process.exitCode = 2;
  } else {
    try {
      const counts = readVerifiedSnapshot(process.argv[3]);
      console.log(JSON.stringify({ ok: true, integrity: 'ok', foreignKeys: 'ok', counts }));
    } catch (error) {
      // Raw SQLite errors can contain identifiers and details from the snapshot.
      console.error(JSON.stringify({ ok: false, check: error instanceof RecoveryError ? error.message : 'unreadable_snapshot' }));
      process.exitCode = 1;
    }
  }
}
