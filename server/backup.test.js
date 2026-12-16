import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oil-backup-'));
process.env.DB_PATH = path.join(dir, 'test.db');
const { app } = await import('./app.js');

let server;
let base;
let generation;

before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
  generation = (await fetch(`${base}/api/objects`)).headers.get('X-Data-Generation');
  assert.ok(generation);
});

after(() => new Promise((resolve) => {
  server.close(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    resolve();
  });
}));

async function send(method, url, body, raw, extraHeaders) {
  const response = await fetch(`${base}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Data-Generation': generation, ...extraHeaders },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  if (response.ok && url === '/api/restore?confirm=replace') {
    generation = response.headers.get('X-Data-Generation');
  }
  return response;
}

const getJson = async (url) => (await fetch(`${base}${url}`)).json();

// Prepare valid legacy fixtures without consuming the shared HTTP preview and restore quota.
async function replace(body) {
  const { previewBackup } = await import('./backup.js');
  const digest = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  const { previewId } = previewBackup(body, 25 * 1024 * 1024, { digest, userId: null });
  return send('POST', '/api/restore?confirm=replace', body, undefined, { 'X-Restore-Preview': previewId });
}

let objectId;
let waterId;
let gardenId;

test('exports the whole database with format and version', async () => {
  const object = await (await send('POST', '/api/objects', { name: 'Haus', tank_size: 750 })).json();
  objectId = object.id;
  waterId = (await (await send('POST', `/api/objects/${objectId}/meters`, { kind: 'water', name: 'Wasser' })).json()).id;
  gardenId = (await (await send('POST', `/api/objects/${objectId}/meters`, { kind: 'water', name: 'Garten', sub_of: waterId })).json()).id;
  await send('POST', '/api/readings', [
    { meter_id: waterId, read_at: '2020-01-01T08:00', meter: 50 },
    { meter_id: gardenId, read_at: '2020-01-01T08:00', meter: 20 },
  ]);
  const res = await fetch(`${base}/api/backup`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition'), /^attachment; filename="usage-counter-backup-\d{4}-\d{2}-\d{2}\.json"$/);
  const backup = await res.json();
  assert.equal(backup.format, 'usage-counter-backup');
  assert.equal(backup.version, 5);
  assert.equal(backup.data.objects.length, 1);
  assert.equal(backup.data.meters.length, 2);
  assert.equal(backup.data.readings.length, 2);
});

test('restore without confirmation changes nothing', async () => {
  const backup = await getJson('/api/backup');
  const res = await send('POST', '/api/restore', backup);
  assert.equal(res.status, 422);
});

test('restore replaces data with the backup', async () => {
  const backup = await getJson('/api/backup');
  await send('POST', '/api/readings', { meter_id: waterId, read_at: '2020-02-01T08:00', meter: 60 });
  assert.equal((await getJson(`/api/objects/${objectId}/readings`)).length, 3);

  const previousGeneration = generation;
  const preview = await send('POST', '/api/restore/preview', backup);
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get('X-Data-Generation'), previousGeneration);
  const { previewId, ...summary } = await preview.json();
  assert.deepEqual(summary, {
    version: 5, grants: 0,
    incoming: { objects: 1, meters: 2, readings: 2, refills: 0, tankLevels: 0, contractDocuments: 0, tariffs: 0 },
    current: { objects: 1, meters: 2, readings: 3, refills: 0, tankLevels: 0, contractDocuments: 0, tariffs: 0 },
  });
  const res = await send('POST', '/api/restore?confirm=replace', backup, undefined, { 'X-Restore-Preview': previewId });
  assert.equal(res.status, 200);
  assert.notEqual(generation, previousGeneration);
  assert.deepEqual(await res.json(), { objects: 1, meters: 2, readings: 2, refills: 0, tankLevels: 0, contractDocuments: 0 });
  const oldClient = await send('DELETE', `/api/objects/${objectId}`, undefined, undefined, {
    'X-Data-Generation': previousGeneration,
  });
  assert.equal(oldClient.status, 409);
  assert.equal((await oldClient.json()).error, 'data.stale');
  const recovery = await getJson('/api/backup/recovery');
  assert.equal(recovery.data.readings.length, 3);

  const readings = await getJson(`/api/objects/${objectId}/readings`);
  assert.deepEqual(readings.map((r) => r.read_at), ['2020-01-01T08:00', '2020-01-01T08:00']);
  const meters = await getJson(`/api/objects/${objectId}/meters`);
  assert.equal(meters.find((m) => m.name === 'Garten').sub_of, waterId);
});

test('restore rejects a wrong format and keeps the data', async () => {
  const before = await getJson('/api/backup');
  assert.equal((await send('POST', '/api/restore?confirm=replace', { format: 'other', version: 1, data: {} })).status, 422);
  assert.equal((await send('POST', '/api/restore?confirm=replace', { format: 'usage-counter-backup', version: 9, data: {} })).status, 422);
  const after = await getJson('/api/backup');
  assert.deepEqual(after.data, before.data);
});

test('restore rejects a dangling reference and keeps the data', async () => {
  const backup = await getJson('/api/backup');
  backup.data.readings.push({ id: 999, meter_id: 12345, read_at: '2020-03-01T08:00', meter: 1, tank_level: null, note: '' });
  const res = await send('POST', '/api/restore?confirm=replace', backup);
  assert.equal(res.status, 422);
  const body = await res.json();
  assert.equal(body.error, 'backup.row');
  assert.equal(body.params.cause.code, 'backup.missingRef');
  assert.equal((await getJson(`/api/objects/${objectId}/readings`)).length, 2);
});

test('restore rejects an invalid row before writing', async () => {
  const oil = await (await send('POST', `/api/objects/${objectId}/meters`, { kind: 'oil', name: 'Heizöl', tank_size: 3000 })).json();
  const backup = await getJson('/api/backup');
  backup.data.refills.push({ id: 1, meter_id: oil.id, filled_at: '2020-02-30T10:00', meter: null, liters: 10, total_eur: null, level_after: null, note: '' });
  const res = await send('POST', '/api/restore?confirm=replace', backup);
  assert.equal(res.status, 422);
  const body = await res.json();
  assert.equal(body.error, 'backup.row');
  assert.equal(body.params.cause.code, 'date.invalid');
  assert.equal((await getJson(`/api/objects/${objectId}/readings`)).length, 2);
});

test('restore rejects entries that are not objects with a client error', async () => {
  const backup = await getJson('/api/backup');
  backup.data.objects.push(null);
  const res = await send('POST', '/api/restore?confirm=replace', backup);
  assert.equal(res.status, 422);
  assert.equal((await res.json()).error, 'backup.rowNotObject');
});

test('restore applies the same limits as the API', async () => {
  const oil = await (await send('POST', `/api/objects/${objectId}/meters`, { kind: 'oil', name: 'Tank', tank_size: 3000 })).json();
  const backup = await getJson('/api/backup');
  backup.data.meters.find((m) => m.id === oil.id).tank_size = 100;
  backup.data.refills.push({ id: 60, meter_id: oil.id, filled_at: '2020-02-05T08:00', meter: null, liters: 10, total_eur: null, level_after: 500, note: '' });
  const res = await send('POST', '/api/restore?confirm=replace', backup);
  assert.equal(res.status, 422);
  const body = await res.json();
  assert.equal(body.error, 'backup.row');
  assert.equal(body.params.cause.code, 'tankSize.belowLevel');
});

test('restore rejects nonnumeric tank levels as invalid rows', async () => {
  const backup = await getJson('/api/backup');
  const oil = backup.data.meters.find((m) => m.kind === 'oil');
  backup.data.tank_levels.push({ id: 1, meter_id: oil.id, read_at: '2020-02-05T08:00', level: '3001' });
  const res = await send('POST', '/api/restore?confirm=replace', backup);
  assert.equal(res.status, 422);
  assert.equal((await res.json()).params.cause.code, 'tankLevel.invalid');
});

test('restore keeps room for SQLite-generated IDs', async () => {
  const backup = await getJson('/api/backup');
  backup.data.objects.push({ id: Number.MAX_SAFE_INTEGER, name: 'Would exhaust IDs' });
  const res = await send('POST', '/api/restore?confirm=replace', backup);
  assert.equal(res.status, 422);
  assert.equal((await res.json()).error, 'backup.id');
});

test('restore rejects a meter value that decreases over time', async () => {
  const backup = await getJson('/api/backup');
  const water = backup.data.meters.find((m) => m.kind === 'water' && m.sub_of == null);
  backup.data.readings.push({ id: 900, meter_id: water.id, read_at: '2020-03-01T08:00', meter: 1, tank_level: null, note: '' });
  backup.data.readings.push({ id: 901, meter_id: water.id, read_at: '2020-04-01T08:00', meter: 0, tank_level: null, note: '' });
  const res = await send('POST', '/api/restore?confirm=replace', backup);
  assert.equal(res.status, 422);
});

test('restore rejects a refill meter value outside the oil readings around it', async () => {
  const backup = await getJson('/api/backup');
  backup.data.meters.push({ id: 77, object_id: objectId, kind: 'oil', name: 'Heizöl', sub_of: null, serial: null, tank_size: null });
  backup.data.readings.push({ id: 77, meter_id: 77, read_at: '2020-01-01T08:00', meter: 100, tank_level: null, note: '' });
  backup.data.readings.push({ id: 78, meter_id: 77, read_at: '2020-03-01T08:00', meter: 200, tank_level: null, note: '' });
  backup.data.refills.push({ id: 50, meter_id: 77, filled_at: '2020-02-01T08:00', meter: 999999, liters: 10, total_eur: null, level_after: null, note: '' });
  const res = await send('POST', '/api/restore?confirm=replace', backup);
  assert.equal(res.status, 422);
});

function timeOrderBackup(refillMeter) {
  return {
    format: 'usage-counter-backup',
    version: 1,
    data: {
      objects: [{ id: 500, name: 'Zeit', tank_size: null }],
      meters: [{ id: 500, object_id: 500, kind: 'oil', name: 'Heizöl', sub_of: null }],
      readings: [
        { id: 1, meter_id: 500, read_at: '2020-01-01T08:00', meter: 100, tank_level: null, note: '' },
        { id: 2, meter_id: 500, read_at: '2020-02-01T08:00', meter: 200, tank_level: null, note: '' },
        { id: 3, meter_id: 500, read_at: '2020-01-15T08:00', meter: 150, tank_level: null, note: '' },
      ],
      refills: [
        { id: 1, object_id: 500, filled_at: '2020-02-15T08:00', meter: refillMeter, liters: 10, total_eur: null, level_after: null, note: '' },
      ],
      tank_levels: [],
    },
  };
}

test('restore checks refill meters against readings in time order, not id order', async () => {
  const below = await send('POST', '/api/restore?confirm=replace', timeOrderBackup(180));
  assert.equal(below.status, 422);
  const above = await replace(timeOrderBackup(210));
  assert.equal(above.status, 200);
});

test('restore refuses bodies above the 25 MB limit', async () => {
  const body = JSON.stringify({ format: 'usage-counter-backup', version: 1, padding: 'x'.repeat(26 * 1024 * 1024) });
  const res = await send('POST', '/api/restore?confirm=replace', undefined, body);
  assert.equal(res.status, 413);
});

test('backup keeps natural gas and utility tariffs and restores older meters without them', async () => {
  const house = await (await send('POST', '/api/objects', { name: 'Gashaus' })).json();
  const gas = await (await send('POST', `/api/objects/${house.id}/meters`, { kind: 'gas', name: 'Gas', serial: 'G-1' })).json();
  const water = await (await send('POST', `/api/objects/${house.id}/meters`, { kind: 'water', name: 'House water' })).json();
  const garden = await (await send('POST', `/api/objects/${house.id}/meters`, { kind: 'water', name: 'Garden', sub_of: water.id })).json();
  const tariff = {
    pricePerKwh: 0.1053, annualBasePrice: 137.5, calorificValue: 11.157, conditionNumber: 0.9486, validFrom: '2024-02-29',
  };
  const utilityTariff = {
    pricePerUnit: 2.45, annualBasePrice: 42, validFrom: '2024-02-29',
    wastewaterPricePerM3: 3.64, wastewaterAnnualBasePrice: 16,
  };
  const path = `/api/meters/${gas.id}/gas-tariff`;
  assert.equal((await send('PUT', path, { tariff })).status, 200);
  assert.equal((await send('PUT', `/api/meters/${water.id}/utility-tariff`, { tariff: utilityTariff })).status, 200);
  const backup = await getJson('/api/backup');
  const gasBackup = backup.data.meters.find((m) => m.id === gas.id);
  assert.deepEqual(gasBackup.gasTariff, tariff);
  assert.equal(gasBackup.serial, 'G-1');
  assert.deepEqual(backup.data.meters.find((m) => m.id === water.id).utilityTariff, utilityTariff);

  const { parseBackup } = await import('./backup.js');
  const invalidUtilityTariff = structuredClone(backup);
  invalidUtilityTariff.data.meters.find(({ id }) => id === garden.id).utilityTariff = utilityTariff;
  assert.throws(() => parseBackup(invalidUtilityTariff), { code: 'backup.row' });
  const wrongMeter = structuredClone(backup);
  wrongMeter.data.meters.find((m) => m.id === gas.id).tank_size = 1000;
  assert.equal((await send('POST', '/api/restore?confirm=replace', wrongMeter)).status, 422);

  const old = structuredClone(backup);
  old.version = 4;
  delete old.data.contract_documents;
  for (const meter of old.data.meters) delete meter.utilityTariff;
  assert.deepEqual(parseBackup(old).meters.find((m) => m.id === gas.id).gasTariff, tariff);
  old.version = 3;
  for (const meter of old.data.meters) delete meter.gasTariff;
  assert.equal((await replace(old)).status, 200);
  const restoredMeter = async (id) => (await getJson(`/api/objects/${house.id}/meters`)).find((m) => m.id === id);
  assert.equal((await restoredMeter(gas.id)).gasTariff, null);
  assert.equal((await restoredMeter(water.id)).utilityTariff, null);
  const recovery = await getJson('/api/backup/recovery');
  assert.deepEqual(recovery.data.meters.find((m) => m.id === gas.id).gasTariff, tariff);
  assert.deepEqual(recovery.data.meters.find((m) => m.id === water.id).utilityTariff, utilityTariff);
  assert.equal((await replace(backup)).status, 200);
  const restored = await restoredMeter(gas.id);
  assert.deepEqual(restored.gasTariff, tariff);
  assert.equal(restored.kind, 'gas');
  assert.equal(restored.serial, 'G-1');
  assert.deepEqual((await restoredMeter(water.id)).utilityTariff, utilityTariff);
});

test('restore rejects a serial number that is not text', async () => {
  const backup = await getJson('/api/backup');
  backup.data.meters[0].serial = 42;
  const res = await send('POST', '/api/restore?confirm=replace', backup);
  assert.equal(res.status, 422);
});

test('restore converts a version 1 backup and moves the tank to the oil meter', async () => {
  const body = {
    format: 'usage-counter-backup',
    version: 1,
    data: {
      objects: [{ id: 700, name: 'Alt', tank_size: 2500 }],
      meters: [{ id: 700, object_id: 700, kind: 'oil', name: 'Heizöl', sub_of: null }],
      readings: [{ id: 1, meter_id: 700, read_at: '2020-01-01T08:00', meter: 100, tank_level: null, note: '' }],
      refills: [{ id: 1, object_id: 700, filled_at: '2020-01-02T08:00', meter: null, liters: 500, total_eur: null, level_after: null, note: '' }],
      tank_levels: [],
    },
  };
  const res = await replace(body);
  assert.equal(res.status, 200);
  const [oil] = (await getJson('/api/objects/700/meters'));
  assert.equal(oil.tank_size, 2500);
  const [refill] = await getJson('/api/objects/700/refills');
  assert.equal(refill.meter_id, oil.id);
});

test('restore rejects a version 1 backup whose object list is not a list', async () => {
  const before = (await getJson('/api/objects')).length;
  const body = {
    format: 'usage-counter-backup',
    version: 1,
    data: { objects: 'alle', meters: [], readings: [], refills: [], tank_levels: [] },
  };
  const res = await send('POST', '/api/restore?confirm=replace', body);
  assert.equal(res.status, 422);
  assert.equal((await getJson('/api/objects')).length, before);
});

test('backup keeps the gas tank density', async () => {
  const house = await (await send('POST', '/api/objects', { name: 'Dichte' })).json();
  const gas = await (await send('POST', `/api/objects/${house.id}/meters`, { kind: 'gas', name: 'Gas', tank_size: 4.5, tank_density: 0.52 })).json();
  const backup = await getJson('/api/backup');
  assert.equal(backup.data.meters.find((m) => m.id === gas.id).tank_density, 0.52);
  assert.equal((await replace(backup)).status, 200);
  const restored = (await getJson(`/api/objects/${house.id}/meters`)).find((m) => m.id === gas.id);
  assert.equal(restored.tank_density, 0.52);
});

test('restore enforces counter chronology between refills with no readings', async () => {
  const body = timeOrderBackup(100);
  body.data.readings = [];
  body.data.refills.push({ ...body.data.refills[0], id: 2, filled_at: '2020-03-15T08:00', meter: 99 });
  const response = await send('POST', '/api/restore/preview', body);
  assert.equal(response.status, 422);
  assert.equal((await response.json()).params.cause.code, 'reading.belowPrevious');
});

test('legacy backup recovery can restore recent local timestamps across client zones', async () => {
  const body = timeOrderBackup(210);
  const object = body.data.objects[0];
  const meter = body.data.meters[0];
  body.version = 2;
  body.data.objects = [{ id: object.id, name: object.name }];
  body.data.readings[2].read_at = '2030-01-15T08:00';
  body.data.readings[2].meter = 250;
  body.data.refills[0].meter_id = meter.id;
  const response = await send('POST', '/api/restore/preview', body, undefined, { 'Time-Zone': 'Pacific/Honolulu' });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).incoming.readings, 3);
});

test('restore requires a generation before accepting a backup', async () => {
  const document = await getJson('/api/backup');
  const response = await fetch(`${base}/api/restore?confirm=replace`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(document),
  });
  assert.equal(response.status, 428);
  assert.equal((await response.json()).error, 'data.generationRequired');
});

test('version 3 preserves the property zone, both repeated UTC instants and refill currency', async () => {
  const body = timeOrderBackup(195);
  body.version = 3;
  body.data.objects = [{ id: 500, name: 'Time and currency', time_zone: 'Europe/Berlin' }];
  body.data.readings = [
    { id: 1, meter_id: 500, read_at: '2020-10-25T00:30Z', meter: 190 },
    { id: 2, meter_id: 500, read_at: '2020-10-25T01:30Z', meter: 200 },
  ];
  body.data.refills = [
    { id: 1, meter_id: 500, filled_at: '2020-10-25T01:00Z', meter: 195, liters: 10, total_eur: 100, currency: 'CHF' },
  ];
  assert.equal((await replace(body)).status, 200);
  const backup = await getJson('/api/backup');
  assert.equal(backup.data.objects[0].time_zone, 'Europe/Berlin');
  assert.deepEqual(backup.data.readings.map((item) => item.read_at), ['2020-10-25T00:30Z', '2020-10-25T01:30Z']);
  assert.equal(backup.data.refills[0].total_eur, 100);
  assert.equal(backup.data.refills[0].currency, 'CHF');
});

test('export stops at the byte limit and closes its read transaction', async () => {
  const { exportBackup } = await import('./backup.js');
  assert.throws(() => exportBackup(100), { code: 'backup.tooLarge' });
  assert.equal(JSON.parse(exportBackup(1024 * 1024)).format, 'usage-counter-backup');
});

test('backup preview rejects duplicate readings and gauges across legacy and UTC timestamps', async () => {
  const body = timeOrderBackup(195);
  body.version = 3;
  body.data.objects = [{ id: 500, name: 'Time', time_zone: 'Europe/Berlin' }];
  const first = { id: 1, meter_id: 500, read_at: '2020-01-25T10:30' };
  const duplicate = { id: 2, meter_id: 500, read_at: '2020-01-25T09:30Z' };
  body.data.refills = [];
  body.data.readings = [{ ...first, meter: 190 }, { ...duplicate, meter: 190 }];
  let response = await send('POST', '/api/restore/preview', body);
  assert.equal(response.status, 422);
  assert.deepEqual(await response.json(), { error: 'backup.duplicate', params: { table: 'readings' } });

  body.data.readings = [];
  body.data.tank_levels = [{ ...first, level: 90 }, { ...duplicate, level: 90 }];
  response = await send('POST', '/api/restore/preview', body);
  assert.equal(response.status, 422);
  assert.deepEqual(await response.json(), { error: 'backup.duplicate', params: { table: 'tank_levels' } });
});

test('unsafe recovery snapshot cancels replacement of an existing legacy database', async () => {
  const { db } = await import('./db.js');
  const current = await getJson('/api/backup');
  const oil = current.data.meters.find((meter) => meter.kind === 'oil');
  const insert = db.prepare('INSERT INTO refills (meter_id, filled_at, meter, liters) VALUES (?, ?, ?, ?)');
  const first = insert.run(oil.id, '2000-01-01T10:00', 150, 10);
  const second = insert.run(oil.id, '2000-01-02T10:00', 149, 10);
  const before = await getJson('/api/backup');
  const previousGeneration = generation;
  try {
    const response = await replace(timeOrderBackup(210));
    assert.equal(response.status, 422);
    const error = await response.json();
    assert.equal(error.error, 'backup.recoveryInvalid');
    assert.equal(error.params.cause.code, 'backup.row');
    assert.equal(response.headers.get('X-Data-Generation'), previousGeneration);
    assert.deepEqual((await getJson('/api/backup')).data, before.data);
  } finally {
    db.prepare('DELETE FROM refills WHERE id IN (?, ?)').run(first.lastInsertRowid, second.lastInsertRowid);
  }
});
