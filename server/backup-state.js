import { randomUUID } from 'node:crypto';
import { db } from './db.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS backup_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    generation TEXT NOT NULL,
    recovery TEXT,
    recovered_at TEXT
  );
`);
db.prepare('INSERT OR IGNORE INTO backup_state (id, generation) VALUES (1, ?)').run(randomUUID());

const current = db.prepare('SELECT generation FROM backup_state WHERE id = 1');
const recovery = db.prepare('SELECT recovery AS body, recovered_at AS date FROM backup_state WHERE id = 1');
const replace = db.prepare('UPDATE backup_state SET generation = ?, recovery = ?, recovered_at = ? WHERE id = 1');

export function dataGeneration() {
  return current.get().generation;
}

export function recoveryBackup() {
  return recovery.get();
}

// The caller commits this alongside the replacement of the ledger.
export function recordRestore(body) {
  replace.run(randomUUID(), body, new Date().toISOString());
}
