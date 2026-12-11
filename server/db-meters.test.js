import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-meters-'));
const file = path.join(dir, 'old.db');

// Meters before gas and serial numbers existed: the CHECK on kind allows only oil, water and power.
const old = new DatabaseSync(file);
old.exec(`
  PRAGMA foreign_keys = ON;
  CREATE TABLE objects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    tank_size REAL
  );
  CREATE TABLE meters (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    object_id INTEGER NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('oil', 'water', 'power')),
    name TEXT NOT NULL,
    sub_of INTEGER REFERENCES meters(id) ON DELETE CASCADE,
    CHECK (sub_of IS NULL OR kind = 'water')
  );
  CREATE TABLE readings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    meter_id INTEGER NOT NULL REFERENCES meters(id) ON DELETE CASCADE,
    read_at TEXT NOT NULL,
    meter REAL NOT NULL,
    tank_level REAL,
    note TEXT NOT NULL DEFAULT '',
    UNIQUE (meter_id, read_at)
  );
  INSERT INTO objects (name, tank_size) VALUES ('Haus', 3000);
  INSERT INTO objects (id, name, tank_size) VALUES (10, 'Two oil meters', 1500);
  INSERT INTO objects (id, name) VALUES (90, 'Removed');
  DELETE FROM objects WHERE id = 90;
  CREATE TABLE refills (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    object_id INTEGER NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
    filled_at TEXT NOT NULL,
    meter REAL,
    liters REAL NOT NULL,
    total_eur REAL,
    level_after REAL,
    note TEXT NOT NULL DEFAULT ''
  );
  INSERT INTO refills (object_id, filled_at, liters) VALUES (1, '2020-01-03T08:00', 500);
  INSERT INTO meters (object_id, kind, name) VALUES (1, 'water', 'Wasser');
  INSERT INTO readings (meter_id, read_at, meter) VALUES (1, '2020-01-01T08:00', 50);
  DELETE FROM meters WHERE id = 1;
  INSERT INTO meters (object_id, kind, name) VALUES (1, 'water', 'Wasser neu');
  INSERT INTO meters (id, object_id, kind, name) VALUES (10, 10, 'oil', 'First'), (11, 10, 'oil', 'Second');
  CREATE TABLE tank_levels (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    object_id INTEGER NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
    read_at TEXT NOT NULL,
    level REAL NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    UNIQUE (object_id, read_at)
  );
  INSERT INTO tank_levels (id, object_id, read_at, level) VALUES (90, 1, '2020-01-03T08:00', 500);
  DELETE FROM tank_levels WHERE id = 90;
`);
old.close();

process.env.DB_PATH = file;
const { db } = await import('./db.js');

after(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('migration keeps readings and accepts gas and serial numbers', () => {
  const water = db.prepare("SELECT id, name, serial FROM meters WHERE kind = 'water'").get();
  assert.deepEqual({ ...water }, { id: 2, name: 'Wasser neu', serial: null });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM readings').get().n, 0);
  db.prepare("INSERT INTO meters (object_id, kind, name, serial) VALUES (1, 'gas', 'Gas', 'G-1')").run();
  assert.throws(() => db.prepare("INSERT INTO meters (object_id, kind, name) VALUES (1, 'coal', 'x')").run());
});

test('an object with a tank but no oil meter gets one, and its refills move to it', () => {
  const oil = db.prepare("SELECT id, name, tank_size, tank_unit FROM meters WHERE object_id = 1 AND kind = 'oil'").get();
  assert.deepEqual({ ...oil }, { id: 12, name: 'Heizöl', tank_size: 3000, tank_unit: 'l' });
  assert.equal(db.prepare('SELECT meter_id FROM refills').get().meter_id, oil.id);
});

test('one object tank becomes the tank of its first oil meter', () => {
  const oil = db.prepare("SELECT tank_size FROM meters WHERE object_id = 10 AND kind = 'oil' ORDER BY id").all();
  assert.deepEqual(oil.map((meter) => meter.tank_size), [1500, null]);
});

test('rebuilding tables preserves allocated IDs even for emptied tables', () => {
  const allocations = db.prepare("SELECT name, seq FROM sqlite_sequence WHERE name IN ('objects', 'tank_levels') ORDER BY name").all();
  assert.deepEqual(allocations.map(({ name, seq }) => [name, seq]), [['objects', 90], ['tank_levels', 90]]);
});

test('migrated meters still cascade their readings on delete', () => {
  db.prepare("INSERT INTO readings (meter_id, read_at, meter) VALUES (2, '2020-01-02T08:00', 60)").run();
  db.prepare('DELETE FROM meters WHERE id = 2').run();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM readings').get().n, 0);
});


test('wood meter upgrade preserves prior tariffs, readings and allocated meter IDs', () => {
  const priorFile = path.join(dir, 'v4.db');
  const prior = new DatabaseSync(priorFile);
  prior.exec(`
    CREATE TABLE objects (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);
    CREATE TABLE meters (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      object_id INTEGER NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('oil', 'water', 'power', 'gas')),
      name TEXT NOT NULL,
      sub_of INTEGER REFERENCES meters(id) ON DELETE CASCADE,
      serial TEXT,
      tank_size REAL,
      tank_unit TEXT NOT NULL DEFAULT 'l',
      tank_density REAL,
      gas_tariff TEXT
    );
    CREATE TABLE readings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      meter_id INTEGER NOT NULL REFERENCES meters(id) ON DELETE CASCADE,
      read_at TEXT NOT NULL,
      meter REAL NOT NULL,
      tank_level REAL,
      note TEXT NOT NULL DEFAULT '',
      UNIQUE (meter_id, read_at)
    );
    INSERT INTO objects (name) VALUES ('House');
    INSERT INTO meters (id, object_id, kind, name) VALUES
      (3, 1, 'gas', 'Gas'), (90, 1, 'power', 'Removed');
    DELETE FROM meters WHERE id = 90;
    INSERT INTO readings (meter_id, read_at, meter) VALUES (3, '2026-01-15T12:00Z', 100);
  `);
  const gasTariff = { pricePerKwh: 0.1, annualBasePrice: 75, validFrom: '2026-01-01', calorificValue: 10, conditionNumber: 1 };
  prior.prepare('UPDATE meters SET gas_tariff = ? WHERE id = 3').run(JSON.stringify(gasTariff));
  prior.close();

  const migrate = () => execFileSync(process.execPath, ['--input-type=module', '-e',
    `const { db } = await import(${JSON.stringify(new URL('./db.js', import.meta.url).href)}); db.close();`],
  { env: { ...process.env, DB_PATH: priorFile } });
  migrate();
  migrate();

  const upgraded = new DatabaseSync(priorFile);
  try {
    assert.deepEqual(JSON.parse(upgraded.prepare('SELECT gas_tariff FROM meters WHERE id = 3').get().gas_tariff), gasTariff);
    assert.equal(upgraded.prepare('SELECT meter FROM readings WHERE meter_id = 3').get().meter, 100);
    assert.deepEqual(upgraded.prepare('PRAGMA foreign_key_check').all(), []);
    const add = upgraded.prepare('INSERT INTO meters (object_id, kind, name) VALUES (1, ?, ?)');
    assert.equal(add.run('pellets', 'Pellets').lastInsertRowid, 91);
    assert.equal(add.run('firewood', 'Firewood').lastInsertRowid, 92);
    assert.throws(() => add.run('coal', 'Unknown'));
    upgraded.prepare('DELETE FROM meters WHERE id = 3').run();
    assert.equal(upgraded.prepare('SELECT count(*) AS n FROM readings').get().n, 0);
  } finally {
    upgraded.close();
  }
});
