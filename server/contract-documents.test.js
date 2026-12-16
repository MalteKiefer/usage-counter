import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-contracts-'));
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

test('preserves bounded private contract PDFs across export and restore', async () => {
  const { parseBackup } = await import('./backup.js');
  const property = await (await send('POST', '/api/objects', { name: 'Contracts' })).json();
  const primary = await (await send('POST', `/api/objects/${property.id}/meters`, { kind: 'water', name: 'Water' })).json();
  const garden = await (await send('POST', `/api/objects/${property.id}/meters`, {
    kind: 'water', name: 'Garden', sub_of: primary.id,
  })).json();
  const route = `/api/meters/${primary.id}/contract-document`;
  const pdf = Buffer.from('%PDF-1.7\nSynthetic fixture\n%%EOF\n');
  const headers = { 'Content-Type': 'application/pdf' };
  assert.deepEqual(await getJson(route + '/status'), { document: null });
  assert.equal((await send('PUT', route, undefined, pdf)).status, 415);
  assert.equal((await send('PUT', route, undefined, pdf, { ...headers, 'Content-Encoding': 'gzip' })).status, 415);
  assert.equal((await send('PUT', route, undefined, '%PDF-1.7\nMissing trailer', headers)).status, 422);
  assert.equal((await send('PUT', route, undefined, Buffer.alloc(2 * 1024 * 1024 + 1), headers)).status, 413);
  assert.equal((await send('PUT', route, undefined, pdf, { ...headers, 'X-Data-Generation': 'old' })).status, 409);
  assert.equal((await send('PUT', `/api/meters/${garden.id}/contract-document`, undefined, pdf, headers)).status, 404);
  const saved = await send('PUT', route, undefined, pdf, headers);
  assert.equal(saved.status, 200);
  const { document } = await saved.json();
  assert.equal(document.size, pdf.length);
  assert.deepEqual(await getJson(route + '/status'), { document });
  const response = await fetch(base + route);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-disposition'), 'attachment; filename="contract.pdf"');
  assert.equal(response.headers.get('content-type'), 'application/pdf');
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), pdf);
  const head = await fetch(base + route, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(Number(head.headers.get('content-length')), pdf.length);
  assert.equal(await head.text(), '');

  const backup = await getJson('/api/backup');
  const exported = { meter_id: primary.id, uploaded_at: document.uploadedAt, pdf_base64: pdf.toString('base64') };
  assert.deepEqual(backup.data.contract_documents, [exported]);
  const incomplete = structuredClone(backup);
  delete incomplete.data.contract_documents;
  assert.throws(() => parseBackup(incomplete), { code: 'backup.tableMissing' });
  assert.doesNotThrow(() => parseBackup({ ...incomplete, version: 4 }));
  for (const documents of [
    [exported, exported],
    [{ ...exported, meter_id: garden.id }],
    [{ ...exported, uploaded_at: '2026-02-31T12:00:00.000Z' }],
    [{ ...exported, pdf_base64: exported.pdf_base64 + ' ' }],
  ]) {
    assert.throws(() => parseBackup({ ...backup, data: { ...backup.data, contract_documents: documents } }), {
      code: 'backup.contractDocument',
    });
  }
  assert.equal((await send('DELETE', route)).status, 204);
  assert.equal((await fetch(base + route)).status, 404);
  const preview = await send('POST', '/api/restore/preview', backup);
  assert.equal(preview.status, 200);
  const { incoming, current, previewId } = await preview.json();
  assert.equal(incoming.contractDocuments, 1);
  assert.equal(current.contractDocuments, 0);
  const restored = await send('POST', '/api/restore?confirm=replace', backup, undefined, { 'X-Restore-Preview': previewId });
  assert.equal(restored.status, 200);
  assert.equal((await restored.json()).contractDocuments, 1);
  assert.deepEqual(Buffer.from(await (await fetch(base + route)).arrayBuffer()), pdf);
  assert.equal((await send('DELETE', `/api/objects/${property.id}`)).status, 204);
  assert.deepEqual((await getJson('/api/backup')).data.contract_documents, []);
});
