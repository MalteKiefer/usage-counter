import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';

process.env.DB_PATH = ':memory:';
const { app } = await import('./app.js');
const { db } = await import('./db.js');

test('restore only replaces the reviewed version, including grants, tariffs and document bytes', async (t) => {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/api/`;
  const generation = (await fetch(base + 'objects')).headers.get('X-Data-Generation');
  const get = async (path) => (await fetch(base + path)).json();
  const post = (path, body, previewId) => fetch(base + path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', 'X-Data-Generation': generation,
      ...(previewId && { 'X-Restore-Preview': previewId }),
    },
    body: JSON.stringify(body),
  });
  const property = await (await post('objects', { name: 'Preview' })).json();
  const meter = await (await post(`objects/${property.id}/meters`, { name: 'Power', kind: 'power' })).json();
  await post('readings', { meter_id: meter.id, read_at: '2025-01-15T10:00Z', meter: 100 });
  const file = await get('backup');
  const preview = async () => {
    const res = await post('restore/preview', file);
    assert.equal(res.status, 200);
    return res.json();
  };
  const replace = (id, body = file) => post('restore?confirm=replace', body, id);
  const reject = async (id, body) => {
    const before = await get('backup');
    const res = await replace(id, body);
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error, 'backup.previewChanged');
    assert.deepEqual((await get('backup')).data, before.data);
    assert.equal((await fetch(base + 'backup/recovery')).status, 404);
  };
  await reject(undefined);
  const { previewId } = await preview();
  await reject(previewId, { ...file, exportedAt: '2025-01-01T10:00:00Z' });
  await post('readings', { meter_id: meter.id, read_at: '2025-01-16T10:00Z', meter: 110 });
  await reject(previewId);
  const sameSize = await preview();
  db.prepare("UPDATE readings SET note = 'corrected' WHERE meter_id = ?").run(meter.id);
  await reject(sameSize.previewId);

  const changedTariff = await preview();
  db.prepare('UPDATE meters SET utility_tariff = ? WHERE id = ?').run(
    JSON.stringify({ pricePerUnit: 0.4, annualBasePrice: 48, validFrom: '2024-01-01' }), meter.id);
  await reject(changedTariff.previewId);
  db.prepare('INSERT INTO contract_documents VALUES (?, ?, ?)').run(
    meter.id, new Date().toISOString(), Buffer.from('%PDF-1.7\nSynthetic fixture\n%%EOF\n'));
  const replacedPdf = await preview();
  assert.equal(replacedPdf.current.tariffs, 1);
  assert.equal(replacedPdf.current.contractDocuments, 1);
  db.prepare('UPDATE contract_documents SET pdf = ?').run(Buffer.from('%PDF-1.7\nDifferent fixture\n%%EOF\n'));
  await reject(replacedPdf.previewId);
  db.exec("INSERT INTO users(issuer, sub, email, name) VALUES ('test', 'test', 'reader@example.org', 'Reader')");
  db.prepare("INSERT INTO object_access VALUES (?, 1, 'viewer')").run(property.id);
  const changedGrant = await preview();
  assert.equal(changedGrant.grants, 1);
  db.exec("UPDATE object_access SET role = 'recorder'");
  await reject(changedGrant.previewId);

  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const expired = await preview();
  t.mock.timers.tick(15 * 60_000);
  await reject(expired.previewId);
  const fresh = await preview();
  t.mock.timers.tick(1);
  assert.equal((await replace(fresh.previewId)).status, 200);
  assert.equal((await get('backup/recovery')).data.readings.length, 2);
  assert.equal((await get('backup')).data.readings.length, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM object_access').get().n, 0);
});
