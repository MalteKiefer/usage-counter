import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyDocument, fetchDocument, fetchDocumentOcr, fetchDocuments, fetchObjects, fetchStorage,
  runB2Job, saveB2Entry, saveStorage, startDocumentOcr, storeDocument, testStorage, uploadDocument,
} from './api.js';

function capture(t) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, ...options });
    return Response.json({}, { headers: { 'X-Data-Generation': 'g1' } });
  });
  return calls;
}

test('library uploads and verified remote downloads retain the ledger generation', async (t) => {
  const calls = capture(t);
  await fetchObjects();
  await fetchDocuments(7);
  const pdf = new File(['%PDF'], 'invoice.pdf', { type: 'application/pdf' });
  await uploadDocument(7, pdf, 'invoice', null);
  await uploadDocument(7, pdf, 'invoice', 'target');
  await storeDocument('doc', 'target');
  await fetchDocument('doc');
  await fetchDocument('doc', true);
  assert.deepEqual(calls.slice(1).map(({ url }) => url), [
    '/api/meters/7/documents', '/api/meters/7/documents', '/api/meters/7/documents',
    '/api/documents/doc/store', '/api/documents/doc/file', '/api/documents/doc/file?source=remote',
  ]);
  assert.equal(calls[2].headers.has('Content-Type'), false);
  assert.equal(calls[2].body.get('file').name, pdf.name);
  assert.equal(calls[2].body.get('kind'), 'invoice');
  assert.equal(calls[2].body.has('storageId'), false);
  assert.equal(calls[3].body.get('storageId'), 'target');
  assert.deepEqual(JSON.parse(calls[4].body), { storageId: 'target' });
  for (const { headers } of calls.slice(1)) assert.equal(headers.get('X-Data-Generation'), 'g1');
});

test('extracting suggestions never submits a review', async (t) => {
  const calls = capture(t);
  await fetchDocumentOcr('item');
  await startDocumentOcr('item');
  assert.deepEqual(calls.map(({ method, url }) => [method ?? 'GET', url]), [
    ['GET', '/api/documents/item/ocr'], ['POST', '/api/documents/item/ocr'],
  ]);
  const review = { confirmed: true, provider: 'Utility' };
  await applyDocument('item', review);
  assert.equal(calls[2].url, '/api/documents/item/apply');
  assert.deepEqual(JSON.parse(calls[2].body), review);
});

test('storage targets use admin endpoints independently of backup jobs', async (t) => {
  const calls = capture(t);
  const target = { provider: 'b2', name: 'Receipts', config: { bucketId: 'receipts' }, enabled: true };
  await fetchStorage();
  await saveStorage(null, target);
  await saveStorage('target', { ...target, enabled: false });
  await testStorage('target');
  assert.deepEqual(calls.map(({ method, url }) => [method ?? 'GET', url]), [
    ['GET', '/api/admin/storage'], ['POST', '/api/admin/storage'],
    ['PUT', '/api/admin/storage/target'], ['POST', '/api/admin/storage/target/test'],
  ]);
  assert.deepEqual(JSON.parse(calls[1].body), target);
  assert.equal(JSON.parse(calls[2].body).enabled, false);
});

test('jobs can reference existing storage targets or direct buckets without copying their configuration', async (t) => {
  const calls = capture(t);
  const shared = { id: 'nightly', storageId: 'home', prefix: 'usage-backups/nightly' };
  const direct = { id: 'weekly', bucketId: 'home', prefix: 'usage-backups/weekly' };
  await saveB2Entry('jobs', null, shared);
  await saveB2Entry('jobs', null, direct);
  await runB2Job(shared.id, 'list');
  assert.deepEqual(calls.map(({ method, url, body }) => [method, url, JSON.parse(body)]), [
    ['POST', '/api/admin/b2/jobs', shared], ['POST', '/api/admin/b2/jobs', direct],
    ['POST', '/api/admin/b2/nightly/list', {}],
  ]);
});
