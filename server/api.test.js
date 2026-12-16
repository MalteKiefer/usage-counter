import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oil-test-'));
process.env.DB_PATH = path.join(dir, 'test.db');
const { app } = await import('./app.js');

let server;
let base;
let generation;
let objectId;
const meters = {};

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

test('creates an object and rejects an empty name', async () => {
  assert.equal((await send('POST', '/api/objects', { name: '  ' })).status, 422);
  assert.equal((await send('POST', '/api/objects', { name: '\0' })).status, 422);
  const res = await send('POST', '/api/objects', { name: 'Haus', tank_size: 750 });
  assert.equal(res.status, 201);
  objectId = (await res.json()).id;
});

test('a first property zone cannot merge observations or reverse counter history', async (t) => {
  const property = await (await send('POST', '/api/objects', { name: 'Legacy' })).json();
  const route = `/api/objects/${property.id}`;
  t.after(() => send('DELETE', route));
  const meter = await (await send('POST', route + '/meters', { name: 'Oil', kind: 'oil' })).json();
  const addReading = (read_at, value) => send('POST', '/api/readings', { meter_id: meter.id, read_at, meter: value });
  const assign = () => send('PUT', route, { name: 'Changed', time_zone: 'Europe/Berlin' });
  async function expectConflict(timestamp) {
    const response = await assign();
    assert.equal(response.status, 422);
    assert.deepEqual(await response.json(), { error: 'time.zoneConflict', params: { meter: 'Oil', timestamp } });
    const current = (await getJson('/api/objects')).find(({ id }) => id === property.id);
    assert.equal(current.time_zone, null);
    assert.equal(current.name, 'Legacy');
  }

  assert.equal((await addReading('2025-01-15T10:00Z', 110)).status, 201);
  const later = await addReading('2025-01-15T11:00', 120);
  assert.equal(later.status, 201);
  await expectConflict('2025-01-15T11:00');
  await send('DELETE', `/api/readings/${(await later.json()).id}`);

  const tank = `/api/meters/${meter.id}`;
  const refill = await send('POST', tank + '/refills', { filled_at: '2025-01-15T10:30', liters: 50, meter: 120 });
  assert.equal(refill.status, 201);
  await expectConflict('2025-01-15T10:00Z');
  await send('DELETE', `/api/refills/${(await refill.json()).id}`);

  for (const read_at of ['2025-01-15T10:00Z', '2025-01-15T11:00']) {
    assert.equal((await send('POST', tank + '/tank-levels', { read_at, level: 100 })).status, 201);
  }
  await expectConflict('2025-01-15T11:00');
  const rename = await send('PUT', route, { name: 'Renamed' });
  assert.equal(rename.status, 200);
  assert.deepEqual(await rename.json(), { ...property, name: 'Renamed' });
  assert.equal((await send('POST', '/api/restore/preview', await getJson('/api/backup'))).status, 200);
});

test('a safe first zone keeps legacy wall times and both UTC occurrences of the repeated hour recoverable', async (t) => {
  const property = await (await send('POST', '/api/objects', { name: 'Legacy Berlin' })).json();
  const route = `/api/objects/${property.id}`;
  t.after(() => send('DELETE', route));
  const meter = await (await send('POST', route + '/meters', { name: 'Power', kind: 'power' })).json();
  // Keep the original spring gap string under the same legacy rules used when restoring.
  const times = ['2025-01-15T11:00', '2025-03-30T02:30', '2025-10-26T00:30Z', '2025-10-26T01:30Z'];
  for (const [i, read_at] of times.entries()) {
    assert.equal((await send('POST', '/api/readings', { meter_id: meter.id, read_at, meter: i + 1 })).status, 201);
  }
  const updated = await send('PUT', route, { time_zone: 'Europe/Berlin' });
  assert.equal(updated.status, 200);
  assert.equal((await updated.json()).time_zone, 'Europe/Berlin');
  assert.equal((await send('PUT', route, { time_zone: 'UTC' })).status, 422);
  const backup = await getJson('/api/backup');
  assert.deepEqual(backup.data.readings.filter((r) => r.meter_id === meter.id).map((r) => r.read_at), times);
  assert.equal((await send('POST', '/api/restore/preview', backup)).status, 200);
});

test('creates meters, garden meter only behind a water meter', async () => {
  const oil = await send('POST', `/api/objects/${objectId}/meters`, { kind: 'oil', name: 'Heizöl' });
  meters.oil = (await oil.json()).id;
  const water = await send('POST', `/api/objects/${objectId}/meters`, { kind: 'water', name: 'Wasser' });
  meters.water = (await water.json()).id;
  const garden = await send('POST', `/api/objects/${objectId}/meters`, {
    kind: 'water',
    name: 'Garten',
    sub_of: meters.water,
  });
  assert.equal(garden.status, 201);
  meters.garden = (await garden.json()).id;
  const power = await send('POST', `/api/objects/${objectId}/meters`, { kind: 'power', name: 'Strom' });
  meters.power = (await power.json()).id;
  assert.equal(
    (await send('POST', `/api/objects/${objectId}/meters`, { kind: 'power', name: 'X', sub_of: meters.water })).status,
    422,
  );
  assert.equal((await getJson(`/api/objects/${objectId}/meters`)).length, 4);
});

test('stores several meters of one moment in one request or none', async () => {
  const ok = await send('POST', '/api/readings', [
    { meter_id: meters.water, read_at: '2020-01-01T08:00', meter: 50 },
    { meter_id: meters.garden, read_at: '2020-01-01T08:00', meter: 20 },
    { meter_id: meters.oil, read_at: '2020-01-01T08:00', meter: 1000 },
  ]);
  assert.equal(ok.status, 201);
  assert.equal((await ok.json()).length, 3);
  const bad = await send('POST', '/api/readings', [
    { meter_id: meters.water, read_at: '2020-01-02T08:00', meter: 51 },
    { meter_id: meters.garden, read_at: '2020-01-02T08:00', meter: 5 },
  ]);
  assert.equal(bad.status, 422);
  const batchError = await bad.json();
  assert.equal(batchError.error, 'reading.entry');
  assert.equal(batchError.params.index, 2);
  assert.equal(batchError.params.cause.code, 'reading.belowPrevious');
  const water = (await getJson(`/api/objects/${objectId}/readings`)).filter((r) => r.meter_id === meters.water);
  assert.deepEqual(water.map((r) => r.read_at), ['2020-01-01T08:00']);
});

test('rejects two entries for the same meter in one request', async () => {
  const res = await send('POST', '/api/readings', [
    { meter_id: meters.water, read_at: '2020-03-01T08:00', meter: 70 },
    { meter_id: meters.water, read_at: '2020-03-02T08:00', meter: 71 },
  ]);
  assert.equal(res.status, 422);
});

test('rejects unknown meter and gauge value on a non-oil meter', async () => {
  assert.equal((await send('POST', '/api/readings', { meter_id: 9999, read_at: '2020-01-02T08:00', meter: 1 })).status, 422);
  assert.equal(
    (await send('POST', '/api/readings', {
      meter_id: meters.water,
      read_at: '2020-01-02T08:00',
      meter: 51,
      tank_level: 300,
    })).status,
    422,
  );
});

test('rejects a meter value below the previous reading of the same meter', async () => {
  assert.equal(
    (await send('POST', '/api/readings', { meter_id: meters.oil, read_at: '2020-01-02T08:00', meter: 990 })).status,
    422,
  );
  assert.equal(
    (await send('POST', '/api/readings', { meter_id: meters.oil, read_at: '2020-01-02T08:00', meter: 1050, tank_level: 300 })).status,
    201,
  );
});

test('duplicate timestamp of one meter gives 409', async () => {
  assert.equal(
    (await send('POST', '/api/readings', { meter_id: meters.oil, read_at: '2020-01-01T08:00', meter: 1000 })).status,
    409,
  );
});

test('rejects impossible date and future reading', async () => {
  assert.equal(
    (await send('POST', '/api/readings', { meter_id: meters.power, read_at: '2020-02-30T10:00', meter: 1 })).status,
    422,
  );
  assert.equal(
    (await send('POST', '/api/readings', { meter_id: meters.power, read_at: '2999-01-01T08:00', meter: 1 })).status,
    422,
  );
});

test('reading, refill, gauge and restore use the browser calendar on a UTC server', async (t) => {
  const previousZone = process.env.TZ;
  process.env.TZ = 'Etc/UTC';
  t.after(() => {
    if (previousZone === undefined) delete process.env.TZ;
    else process.env.TZ = previousZone;
  });
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-03-29T22:30:00Z') });
  const date = '2026-03-30T00:30';
  const object = await send('POST', '/api/objects', { name: 'Time zone fixture' }).then((res) => res.json());
  const meter = await send('POST', `/api/objects/${object.id}/meters`, { kind: 'oil', name: 'Tank' }).then((res) => res.json());
  const post = (url, body) => send('POST', url, body, undefined, { 'Time-Zone': 'Europe/Berlin' });

  try {
    const reading = { meter_id: meter.id, read_at: date, meter: 100 };
    assert.equal((await send('POST', '/api/readings', reading)).status, 422);
    assert.equal((await post('/api/readings', reading)).status, 201);
    const future = await post('/api/readings', { ...reading, read_at: '2026-03-30T00:36' });
    assert.equal(future.status, 422);
    assert.equal((await future.json()).error, 'date.future');
    assert.equal((await post(`/api/meters/${meter.id}/refills`, { filled_at: date, liters: 50 })).status, 201);
    assert.equal((await post(`/api/meters/${meter.id}/tank-levels`, { read_at: date, level: 50 })).status, 201);
    const backup = await getJson('/api/backup');
    const { previewId } = await (await post('/api/restore/preview', backup)).json();
    assert.equal((await send('POST', '/api/restore?confirm=replace', backup, undefined, {
      'Time-Zone': 'Europe/Berlin', 'X-Restore-Preview': previewId,
    })).status, 200);
  } finally {
    await send('DELETE', `/api/objects/${object.id}`);
  }
});

test('malformed JSON is a client error', async () => {
  assert.equal((await send('POST', '/api/readings', undefined, '{bad')).status, 400);
});

test('unknown API path returns JSON 404', async () => {
  const res = await fetch(`${base}/api/nope`);
  assert.equal(res.status, 404);
  assert.equal(res.headers.get('content-type').startsWith('application/json'), true);
});

test('tank size of a meter is validated', async () => {
  assert.equal((await send('PUT', `/api/meters/${meters.oil}`, { tank_size: 0 })).status, 422);
  assert.equal((await send('PUT', `/api/meters/${meters.water}`, { tank_size: 500 })).status, 422);
  const res = await send('PUT', `/api/meters/${meters.oil}`, { tank_size: 3000 });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).tank_size, 3000);
});

test('stores standalone tank level on the tank meter and rejects above tank size', async () => {
  const ok = await send('POST', `/api/meters/${meters.oil}/tank-levels`, { read_at: '2020-01-02T08:00', level: 400 });
  assert.equal(ok.status, 201);
  assert.equal(
    (await send('POST', `/api/meters/${meters.oil}/tank-levels`, { read_at: '2020-01-03T08:00', level: 4000 })).status,
    422,
  );
  assert.equal((await send('POST', `/api/meters/${meters.water}/tank-levels`, { read_at: '2020-01-03T08:00', level: 1 })).status, 422);
  const [row] = (await getJson(`/api/objects/${objectId}/tank-levels`)).filter((l) => l.meter_id === meters.oil);
  assert.equal((await send('DELETE', `/api/tank-levels/${row.id}`)).status, 204);
});

test('refill meter must fit the oil readings of the tank', async () => {
  const low = await send('POST', `/api/meters/${meters.oil}/refills`, {
    filled_at: '2020-01-04T08:00',
    meter: 1040,
    liters: 100,
  });
  assert.equal(low.status, 422);
  const ok = await send('POST', `/api/meters/${meters.oil}/refills`, {
    filled_at: '2020-01-04T08:00',
    meter: 1150,
    liters: 100,
  });
  assert.equal(ok.status, 201);
  const body = await ok.json();
  assert.equal(body.meter, 1150);
  assert.equal(body.meter_id, meters.oil);
  assert.equal((await send('DELETE', `/api/refills/${body.id}`)).status, 204);
});

test('rejects refill with zero liters or level above tank size', async () => {
  assert.equal((await send('POST', `/api/meters/${meters.oil}/refills`, { filled_at: '2020-01-06T08:00', liters: 0 })).status, 422);
  assert.equal(
    (await send('POST', `/api/meters/${meters.oil}/refills`, { filled_at: '2020-01-06T08:00', liters: 100, level_after: 3500 })).status,
    422,
  );
});

test('new readings and refills preserve the order of previously saved refill counter values', async () => {
  const oil = await (await send('POST', `/api/objects/${objectId}/meters`, { kind: 'oil', name: 'Tank counter' })).json();
  const refill = await send('POST', `/api/meters/${oil.id}/refills`, { filled_at: '2020-07-02T08:00', meter: 100, liters: 100 });
  assert.equal(refill.status, 201);
  const decreasingRefill = await send('POST', `/api/meters/${oil.id}/refills`, { filled_at: '2020-07-03T08:00', meter: 90, liters: 100 });
  assert.equal(decreasingRefill.status, 422);
  assert.equal((await decreasingRefill.json()).error, 'reading.belowPrevious');

  const early = { meter_id: oil.id, read_at: '2020-07-01T08:00', meter: 110 };
  const late = { meter_id: oil.id, read_at: '2020-07-03T08:00', meter: 90 };
  for (const [reading, code] of [[early, 'reading.aboveNext'], [late, 'reading.belowPrevious']]) {
    const res = await send('POST', '/api/readings', reading);
    assert.equal(res.status, 422);
    assert.equal((await res.json()).error, code);
  }

  assert.equal((await send('POST', '/api/readings', { ...early, meter: 90 })).status, 201);
  assert.equal((await send('POST', '/api/readings', { ...late, meter: 110 })).status, 201);
  const backup = await getJson('/api/backup');
  const { previewId } = await (await send('POST', '/api/restore/preview', backup)).json();
  assert.equal((await send('POST', '/api/restore?confirm=replace', backup, undefined, {
    'X-Restore-Preview': previewId,
  })).status, 200);
  assert.equal((await send('DELETE', `/api/meters/${oil.id}`)).status, 204);
});

test('tank size of a meter cannot drop below stored levels', async () => {
  // oil reading 2020-01-02 holds a gauge value of 300 L
  assert.equal((await send('PUT', `/api/meters/${meters.oil}`, { tank_size: 250 })).status, 422);
  assert.equal((await send('PUT', `/api/meters/${meters.oil}`, { tank_size: 3000 })).status, 200);
});

test('deleting a meter removes its readings', async () => {
  await send('POST', '/api/readings', { meter_id: meters.power, read_at: '2020-01-01T08:00', meter: 5 });
  assert.equal((await send('DELETE', `/api/meters/${meters.power}`)).status, 204);
  const left = await getJson(`/api/objects/${objectId}/readings`);
  assert.equal(left.some((r) => r.meter_id === meters.power), false);
});

test('session endpoint reports that sign-in is off, without a user', async () => {
  assert.deepEqual(await getJson('/api/session'), { auth: { enabled: false }, user: null });
});

test('answers only to local host names', async () => {
  const status = await new Promise((resolve, reject) => {
    const req = http.get(`${base}/api/objects`, { headers: { Host: 'evil.test' } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
  });
  assert.equal(status, 403);
});

test('sends security headers', async () => {
  const res = await fetch(`${base}/api/objects`);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
});

test('meters take a serial number, gas is a kind, and serial numbers are checked', async () => {
  const created = await send('POST', `/api/objects/${objectId}/meters`, { kind: 'gas', name: 'Gaszähler', serial: ' G-4711 ' });
  assert.equal(created.status, 201);
  const gas = await created.json();
  assert.equal(gas.serial, 'G-4711');
  assert.equal((await send('POST', `/api/objects/${objectId}/meters`, { kind: 'oil', name: 'Öl', serial: '1' })).status, 422);
  assert.equal((await send('POST', `/api/objects/${objectId}/meters`, { kind: 'power', name: 'Strom', serial: 'a;b' })).status, 422);
  assert.equal((await send('POST', `/api/objects/${objectId}/meters`, { kind: 'power', name: 'Strom', serial: 'x'.repeat(51) })).status, 422);
  const renamed = await send('PUT', `/api/meters/${gas.id}`, { name: 'Gas Keller', serial: '' });
  assert.equal(renamed.status, 200);
  const body = await renamed.json();
  assert.equal(body.name, 'Gas Keller');
  assert.equal(body.serial, null);
  assert.equal((await send('PUT', `/api/meters/${gas.id}`, { serial: 42 })).status, 422);
  assert.equal((await send('PUT', '/api/meters/9999', { name: 'x' })).status, 404);
});

test('validates, saves and removes tariffs only on natural gas meters', async () => {
  const meter = await (await send('POST', `/api/objects/${objectId}/meters`, { kind: 'gas', name: 'Erdgas' })).json();
  assert.equal(meter.gasTariff, null);
  const route = `/api/meters/${meter.id}/gas-tariff`;
  const tariff = {
    pricePerKwh: 0.1053, annualBasePrice: 0, calorificValue: 11.157, conditionNumber: 0.9486, validFrom: '2024-02-29',
  };
  assert.equal((await send('PUT', route, { tariff }, undefined, { 'X-Data-Generation': 'superseded' })).status, 409);
  for (const bad of [
    {},
    { tariff: { ...tariff, pricePerKwh: '0.1053' } },
    { tariff: { ...tariff, annualBasePrice: -1 } },
    { tariff: { ...tariff, calorificValue: 0 } },
    { tariff: { ...tariff, conditionNumber: 0 } },
    { tariff: { ...tariff, validFrom: '2023-02-29' } },
    { tariff: { ...tariff, currency: 'USD' } },
  ]) {
    const response = await send('PUT', route, bad);
    assert.equal(response.status, 422);
    assert.equal((await response.json()).error, 'gasTariff.invalid');
  }
  assert.equal((await send('PUT', `/api/meters/${meters.oil}/gas-tariff`, { tariff })).status, 422);
  const saved = await send('PUT', route, { tariff });
  assert.equal(saved.status, 200);
  assert.deepEqual((await saved.json()).gasTariff, tariff);
  assert.deepEqual((await getJson(`/api/objects/${objectId}/meters`)).find(({ id }) => id === meter.id).gasTariff, tariff);
  const renamed = await send('PUT', `/api/meters/${meter.id}`, { name: 'Erdgas Keller' });
  assert.deepEqual((await renamed.json()).gasTariff, tariff);

  const conversion = await send('PUT', `/api/meters/${meter.id}`, { tank_size: 1000 });
  assert.equal(conversion.status, 422);
  assert.equal((await conversion.json()).error, 'gasTariff.removeBeforeTank');
  assert.equal((await (await send('PUT', route, { tariff: null })).json()).gasTariff, null);
  assert.equal((await send('PUT', `/api/meters/${meter.id}`, { tank_size: 1000 })).status, 200);
  assert.equal((await send('PUT', route, { tariff })).status, 422);
  assert.equal((await send('DELETE', `/api/meters/${meter.id}`)).status, 204);
});

test('validates utility tariffs, restricts wastewater to main water meters and normalizes omitted charges', async () => {
  const tariff = { pricePerUnit: 2.45, annualBasePrice: 42, validFrom: '2024-02-29' };
  const waterTariff = { ...tariff, wastewaterPricePerM3: 3.64, wastewaterAnnualBasePrice: 16 };
  const route = `/api/meters/${meters.water}/utility-tariff`;
  assert.equal((await send('PUT', route, { tariff }, undefined, { 'X-Data-Generation': 'superseded' })).status, 409);

  for (const bad of [undefined, [], { ...tariff, validFrom: '2025-02-29' },
    { ...tariff, pricePerUnit: '2.45' }, { ...tariff, annualBasePrice: -1 },
    { ...tariff, wastewaterPricePerM3: null }, { ...tariff, wastewaterAnnualBasePrice: -1 },
    { ...tariff, arbitraryPrice: 10 }]) {
    const invalid = await send('PUT', route, { tariff: bad });
    assert.equal(invalid.status, 422);
    assert.equal((await invalid.json()).error, 'utilityTariff.invalid');
  }
  for (const id of [meters.garden, meters.oil]) {
    const unsupported = await send('PUT', `/api/meters/${id}/utility-tariff`, { tariff });
    assert.equal(unsupported.status, 422);
    assert.equal((await unsupported.json()).error, 'utilityTariff.meter');
  }
  const saved = await send('PUT', route, { tariff: waterTariff });
  assert.equal(saved.status, 200);
  assert.deepEqual((await saved.json()).utilityTariff, waterTariff);
  assert.deepEqual((await getJson(`/api/objects/${objectId}/meters`)).find(({ id }) => id === meters.water).utilityTariff, waterTariff);
  assert.equal((await (await send('PUT', route, { tariff: null })).json()).utilityTariff, null);

  for (const kind of ['power', 'pellets', 'firewood']) {
    const meter = await (await send('POST', `/api/objects/${objectId}/meters`, { kind, name: kind })).json();
    assert.equal(meter.utilityTariff, null);
    const meterRoute = `/api/meters/${meter.id}/utility-tariff`;
    assert.equal((await send('PUT', meterRoute, { tariff: waterTariff })).status, 422);
    const valid = { ...tariff, pricePerUnit: 120 };
    const result = await send('PUT', meterRoute, { tariff: valid });
    assert.equal(result.status, 200);
    assert.deepEqual((await result.json()).utilityTariff, { ...valid, wastewaterPricePerM3: 0, wastewaterAnnualBasePrice: 0 });
    assert.equal((await send('DELETE', `/api/meters/${meter.id}`)).status, 204);
  }
});

test('only tank meters take refills, and a gas tank can be added and kept', async () => {
  const direct = await (await send('POST', `/api/objects/${objectId}/meters`, { kind: 'gas', name: 'Gas direkt' })).json();
  assert.equal(direct.tank_size, null);
  const refill = { filled_at: '2020-05-01T08:00', liters: 10 };
  assert.equal((await send('POST', `/api/meters/${direct.id}/refills`, refill)).status, 422);
  assert.equal((await send('POST', `/api/meters/${meters.water}/refills`, refill)).status, 422);
  const tank = await (await send('PUT', `/api/meters/${direct.id}`, { tank_size: 1100 })).json();
  assert.equal(tank.tank_size, 1100);
  const added = await send('POST', `/api/meters/${direct.id}/refills`, refill);
  assert.equal(added.status, 201);
  const filled = await added.json();
  assert.equal(filled.meter_id, direct.id);
  assert.equal((await send('PUT', `/api/meters/${direct.id}`, { tank_size: null })).status, 422);
  assert.equal((await send('DELETE', `/api/refills/${filled.id}`)).status, 204);
  assert.equal((await send('PUT', `/api/meters/${direct.id}`, { tank_size: null })).status, 200);
});

test('gas tanks can be given in kilograms, oil tanks cannot', async () => {
  const bottle = await send('POST', `/api/objects/${objectId}/meters`, { kind: 'gas', name: 'Flasche', tank_size: 11, tank_unit: 'kg' });
  assert.equal(bottle.status, 201);
  const gas = await bottle.json();
  assert.equal(gas.tank_unit, 'kg');
  const invalid = await send('PUT', `/api/meters/${gas.id}`, { tank_unit: null });
  assert.equal(invalid.status, 422);
  assert.equal((await invalid.json()).error, 'tankUnit.invalid');
  assert.equal((await send('POST', `/api/objects/${objectId}/meters`, { kind: 'oil', name: 'Öl kg', tank_unit: 'kg' })).status, 422);
  assert.equal((await send('POST', `/api/objects/${objectId}/meters`, { kind: 'gas', name: 'Pfund', tank_unit: 'lb' })).status, 422);
  assert.equal((await send('PUT', `/api/meters/${gas.id}`, { tank_unit: 'l' })).status, 200);
  const refill = await send('POST', `/api/meters/${gas.id}/refills`, { filled_at: '2020-06-01T08:00', liters: 4.5 });
  assert.equal(refill.status, 201);
  assert.equal((await send('PUT', `/api/meters/${gas.id}`, { tank_unit: 'kg' })).status, 422);
  assert.equal((await send('DELETE', `/api/meters/${gas.id}`)).status, 204);
});

test('gas tanks keep a density in kg per litre, other meters do not', async () => {
  const bottle = await send('POST', `/api/objects/${objectId}/meters`, { kind: 'gas', name: 'Flüssiggas', tank_size: 11, tank_unit: 'kg', tank_density: 0.5 });
  assert.equal(bottle.status, 201);
  const gas = await bottle.json();
  assert.equal(gas.tank_density, 0.5);
  assert.equal((await send('POST', `/api/objects/${objectId}/meters`, { kind: 'oil', name: 'Öl dichte', tank_density: 0.5 })).status, 422);
  assert.equal((await send('PUT', `/api/meters/${gas.id}`, { tank_density: 2 })).status, 422);
  const updated = await send('PUT', `/api/meters/${gas.id}`, { tank_density: null });
  assert.equal(updated.status, 200);
  assert.equal((await updated.json()).tank_density, null);
  assert.equal((await send('DELETE', `/api/meters/${gas.id}`)).status, 204);
});

test('deleting an object removes its meters', async () => {
  assert.equal((await send('DELETE', `/api/objects/${objectId}`)).status, 204);
  assert.equal((await send('GET', `/api/objects/${objectId}/meters`)).status, 404);
});

test('keeps both readings in the repeated local hour and displays them in instant order', async () => {
  const created = await send('POST', '/api/objects', { name: 'Berlin property', time_zone: 'Europe/Berlin' });
  assert.equal(created.status, 201);
  const object = await created.json();
  assert.equal(object.time_zone, 'Europe/Berlin');
  const added = await send('POST', `/api/objects/${object.id}/meters`, { kind: 'water', name: 'Water' });
  const meter = await added.json();
  const early = { meter_id: meter.id, read_at: '2020-10-25T00:30Z', meter: 10 };
  const late = { ...early, read_at: '2020-10-25T01:30Z', meter: 12 };
  assert.equal((await send('POST', '/api/readings', late)).status, 201);
  const reading = await send('POST', '/api/readings', early);
  assert.equal(reading.status, 201);
  const row = await reading.json();
  const rows = await getJson(`/api/objects/${object.id}/readings`);
  assert.deepEqual(rows.map(({ read_at }) => read_at), [early.read_at, late.read_at]);
  const ambiguous = await send('POST', '/api/readings', { ...early, read_at: '2020-10-25T02:30' });
  assert.equal(ambiguous.status, 422);
  assert.equal((await ambiguous.json()).error, 'date.ambiguous');
  const resolved = await send('POST', '/api/readings', { ...early, read_at: '2020-10-25T03:30', meter: 13 });
  assert.equal(resolved.status, 201);
  assert.equal((await resolved.json()).read_at, '2020-10-25T02:30Z');
  assert.equal((await send('PUT', `/api/readings/${row.id}`, { meter: 13 })).status, 422);
  const correction = await send('PUT', `/api/readings/${row.id}`, { meter: 11, note: 'Verified' });
  assert.equal(correction.status, 200);
  assert.equal((await correction.json()).read_at, early.read_at);
  assert.equal((await send('PUT', `/api/readings/${row.id}`, { meter: 10, expectedMeter: 9 })).status, 409);
  const noteOnly = await send('PUT', `/api/readings/${row.id}`, { note: 'Checked again', expectedNote: 'Verified' });
  assert.equal(noteOnly.status, 200);
  assert.equal((await noteOnly.json()).meter, 11);
});

test('rejects invalid time zones and arbitrary refill currency codes', async () => {
  assert.equal((await send('POST', '/api/objects', { name: 'Invalid zone', time_zone: 'Europe/Unknown' })).status, 422);
  const property = await send('POST', '/api/objects', { name: 'Currency property', time_zone: 'Europe/Zurich' });
  assert.equal(property.status, 201);
  const object = await property.json();
  const tank = await send('POST', `/api/objects/${object.id}/meters`, { kind: 'oil', name: 'Currency test', tank_size: 750 });
  assert.equal(tank.status, 201);
  const { id } = await tank.json();
  const data = { filled_at: '2020-01-01T04:30Z', liters: 123, total_eur: 100, currency: 'CHF' };
  const created = await send('POST', `/api/meters/${id}/refills`, data);
  assert.equal(created.status, 201);
  assert.equal((await created.json()).currency, 'CHF');
  assert.equal((await send('POST', `/api/meters/${id}/refills`, { ...data, currency: 'ZZZ' })).status, 422);
});

test('reading CSV previews, merges atomically, rejects stale previews and quotes spreadsheet notes', async () => {
  const object = await (await send('POST', '/api/objects', { name: 'CSV property' })).json();
  const other = await (await send('POST', '/api/objects', { name: 'Other property' })).json();
  const meter = await (await send('POST', `/api/objects/${object.id}/meters`, { kind: 'water', name: 'Water' })).json();
  const unrelated = await (await send('POST', `/api/objects/${other.id}/meters`, { kind: 'water', name: 'Other' })).json();
  const readingsUrl = `/api/objects/${object.id}/readings`;
  const importUrl = readingsUrl + '/import';
  const baseRow = { meter_id: meter.id, read_at: '2021-01-01T10:00', meter: 1, note: '=1+2' };
  const second = { ...baseRow, read_at: '2021-02-01T10:00', meter: 2, note: "'quoted" };
  const outside = { ...baseRow, meter_id: unrelated.id };
  const preview = (rows) => send('POST', importUrl + '/preview', { rows }).then((res) => res.json());
  const merge = (rows, previewId) => send('POST', importUrl, { rows, previewId, confirm: 'merge' });

  const conflict = await preview([baseRow, outside]);
  assert.equal(conflict.rows[1].error.code, 'meter.unknown');
  assert.equal((await merge([baseRow, outside], conflict.previewId)).status, 409);
  assert.deepEqual(await getJson(readingsUrl), []);

  const inverted = await preview([baseRow, { ...second, meter: 0 }]);
  assert.equal(inverted.rows[1].error.code, 'reading.belowPrevious');

  const rows = [baseRow, second];
  const clean = await preview(rows);
  assert.deepEqual(clean.rows.map(({ status }) => status), ['new', 'new']);
  assert.deepEqual(await getJson(readingsUrl), []);
  assert.equal((await merge([baseRow, { ...second, note: 'changed' }], clean.previewId)).status, 409);
  assert.equal((await merge(rows, clean.previewId)).status, 200);
  assert.equal((await merge(rows, clean.previewId)).status, 409);
  assert.deepEqual((await preview(rows)).rows.map(({ status }) => status), ['unchanged', 'unchanged']);
  assert.equal((await preview([{ ...baseRow, note: 'overwrite' }])).conflicts, 1);

  const csv = await send('GET', readingsUrl + '.csv');
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  const exported = await csv.text();
  assert.ok(exported.includes('meter_id,read_at,meter,note\r\n'));
  assert.ok(exported.includes("\"'=1+2\""));
  assert.ok(exported.includes("\"''quoted\""));
  assert.equal((await getJson(readingsUrl)).length, 2);
});

test('offers water repair only as a review and applies matching proposals with a private backup', async () => {
  const clean = await getJson('/api/water-migration');
  assert.deepEqual(clean.suggestedPlan, []);
  const object = await (await send('POST', '/api/objects', { name: 'Repair water ledger' })).json();
  const meter = await (await send('POST', `/api/objects/${object.id}/meters`, { kind: 'water', name: 'Water' })).json();
  for (const [read_at, value] of [['2020-01-01T10:00', 720], ['2020-01-02T10:00', 720120]]) {
    assert.equal((await send('POST', '/api/readings', { meter_id: meter.id, read_at, meter: value })).status, 201);
  }
  const preview = await getJson('/api/water-migration');
  assert.equal(preview.suggestedPlan.length, 1);
  const [proposal] = preview.suggestedPlan;
  assert.equal(proposal.corrected, 720.12);
  assert.equal(preview.issues.find(({ id }) => id === proposal.id).objectId, object.id);
  assert.equal((await send('POST', '/api/water-migration', { plan: [{ ...proposal, extra: true }] })).status, 422);
  const altered = await send('POST', '/api/water-migration', { plan: [{ ...proposal, corrected: 721 }] });
  assert.equal(altered.status, 409);
  assert.equal((await altered.json()).error, 'waterMigration.reviewChanged');
  assert.equal((await getJson(`/api/objects/${object.id}/readings`)).at(-1).meter, 720120);
  assert.equal(fs.readdirSync(dir).filter((entry) => entry.includes('before-water-migration')).length, 0);

  const applied = await send('POST', '/api/water-migration', { plan: [proposal] });
  assert.equal(applied.status, 200);
  const result = await applied.json();
  assert.equal(result.corrected, 1);
  assert.match(result.backup, /^usage-counter-before-water-migration-[a-f0-9-]+\.db$/);
  const backupPath = path.join(dir, result.backup);
  assert.equal(fs.statSync(backupPath).mode & 0o777, 0o600);
  const snapshot = new DatabaseSync(backupPath, { readOnly: true });
  try {
    assert.equal(snapshot.prepare('SELECT meter FROM readings WHERE id = ?').get(proposal.id).meter, 720120);
  } finally {
    snapshot.close();
  }
  assert.equal((await getJson(`/api/objects/${object.id}/readings`)).at(-1).meter, 720.12);
  assert.equal((await send('POST', '/api/water-migration', { plan: [proposal] })).status, 409);
  const nextGeneration = applied.headers.get('X-Data-Generation');
  assert.ok(nextGeneration && nextGeneration !== generation);
  generation = nextGeneration;
  assert.deepEqual((await getJson('/api/water-migration')).suggestedPlan, []);
});

test('retries reuse a delivery, independent deliveries in the same minute are allowed', async () => {
  const { randomUUID } = await import('node:crypto');
  const obj = await (await send('POST', '/api/objects', { name: 'Deliveries' })).json();
  const tank = await (await send('POST', `/api/objects/${obj.id}/meters`, { kind: 'oil', name: 'Tank' })).json();
  const receipt = { filled_at: '2025-08-03T10:00Z', liters: 500, total_eur: 550, currency: 'EUR', operationId: randomUUID() };
  const save = (extra) => send('POST', `/api/meters/${tank.id}/refills`, { ...receipt, ...extra });
  const first = await save();
  assert.equal(first.status, 201);
  const retry = await save();
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), await first.json());
  assert.equal((await save({ liters: 501 })).status, 409);
  assert.equal((await save({ operationId: 'invalid' })).status, 422);
  assert.equal((await save({ operationId: randomUUID() })).status, 201);
  assert.equal((await getJson(`/api/objects/${obj.id}/refills`)).length, 2);
  assert.equal((await send('DELETE', `/api/objects/${obj.id}`)).status, 204);
});
