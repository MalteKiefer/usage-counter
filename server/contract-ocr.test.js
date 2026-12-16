import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = mkdtempSync(join(tmpdir(), 'usage-contract-ocr-test-'));
const spool = join(directory, 'spool');
process.env.DB_PATH = join(directory, 'test.db');
process.env.OCR_SPOOL_DIR = spool;
const { app } = await import('./app.js');
const { enqueueOcrJob, markWorkerAlive, ocrHealth, ocrRevision, prepareOcrSpool, readOcrJob, OCR_PENDING_AGE } = await import('./contract-ocr.js');
const { processOcrJobs } = await import('./ocr-worker.js');

const pdf = Buffer.from('%PDF-1.7\nSynthetic sample\n%%EOF\n');
let server;
let base;
let generation;

before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
  generation = (await fetch(base + '/api/objects')).headers.get('X-Data-Generation');
  assert.ok(generation);
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(directory, { recursive: true, force: true });
});

function send(method, route, { body, raw, expected = generation, previewId } = {}) {
  const headers = { 'X-Data-Generation': expected };
  if (previewId) headers['X-Restore-Preview'] = previewId;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (raw !== undefined) headers['Content-Type'] = 'application/pdf';
  return fetch(base + route, { method, headers, body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined) });
}

test('requires a private absolute OCR spool and never changes permissions on existing directories', () => {
  const path = join(directory, 'spool-mode');
  assert.throws(() => prepareOcrSpool('relative'), /absolute/);
  prepareOcrSpool(path);
  assert.equal(lstatSync(path).mode & 0o777, 0o700);
  const alias = join(directory, 'spool-link');
  symlinkSync(path, alias, 'dir');
  assert.throws(() => prepareOcrSpool(alias + '/'), /private directory/);
  chmodSync(path, 0o750);
  assert.throws(() => prepareOcrSpool(path), /private directory/);
  assert.equal(lstatSync(path).mode & 0o777, 0o750);
});

test('reports only heartbeat and queue metrics without consuming pending work', async () => {
  const queue = prepareOcrSpool(join(directory, 'health'));
  function check(exitCode) {
    const worker = fileURLToPath(new URL('./ocr-worker.js', import.meta.url));
    const result = spawnSync(process.execPath, [worker, '--healthcheck'], {
      env: { OCR_SPOOL_DIR: queue }, encoding: 'utf8',
    });
    assert.equal(result.status, exitCode, result.stderr);
    return JSON.parse(result.stdout);
  }
  assert.deepEqual(check(1), {
    ready: false, heartbeatAgeSeconds: null, queueDepth: 0, oldestPendingSeconds: 0, failedJobs: 0,
  });
  const meter = { kind: 'power' };
  enqueueOcrJob(queue, meter, 'a'.repeat(64), pdf);
  await processOcrJobs(queue, async () => { throw new Error('test subprocess failure'); });
  const revision = 'b'.repeat(64);
  enqueueOcrJob(queue, meter, revision, pdf);
  markWorkerAlive(queue);
  const now = Date.now();
  const health = check(0);
  assert.equal(health.ready, true);
  assert.ok(health.heartbeatAgeSeconds >= 0);
  assert.equal(health.queueDepth, 1);
  assert.equal(health.failedJobs, 1);
  assert.equal(ocrHealth(queue, now + 121_000).ready, false);
  const old = now - OCR_PENDING_AGE - 1000;
  const job = join(queue, revision + '-power');
  utimesSync(join(job, 'input.pdf'), old / 1000, old / 1000);
  renameSync(join(job, 'input.pdf'), join(job, 'work.pdf'));
  assert.ok(check(1).oldestPendingSeconds > OCR_PENDING_AGE / 1000);
  assert.deepEqual(readdirSync(job), ['work.pdf']);
});

test('creates a protected OCR proposal and changes the tariff only after explicit user save', async () => {
  const property = await (await send('POST', '/api/objects', { body: { name: 'Contract review' } })).json();
  const metersRoute = `/api/objects/${property.id}/meters`;
  const power = await (await send('POST', metersRoute, { body: { kind: 'power', name: 'Power' } })).json();
  const oil = await (await send('POST', metersRoute, { body: { kind: 'oil', name: 'Oil' } })).json();
  const documentRoute = `/api/meters/${power.id}/contract-document`;
  const ocrRoute = documentRoute + '/ocr';
  const saveRoute = `/api/meters/${power.id}/utility-tariff`;
  assert.equal((await send('GET', ocrRoute)).status, 404);
  assert.deepEqual(await (await send('GET', `/api/meters/${oil.id}/contract-document/ocr`)).json(), { state: 'disabled' });
  assert.equal((await send('PUT', documentRoute, { raw: pdf })).status, 200);
  assert.deepEqual(await (await send('GET', ocrRoute)).json(), { state: 'idle' });
  assert.equal((await send('POST', ocrRoute, { expected: 'old' })).status, 409);
  const started = await send('POST', ocrRoute);
  assert.equal(started.status, 202);
  const { state, revision } = await started.json();
  assert.equal(state, 'pending');
  assert.match(revision, /^[a-f0-9]{64}$/);
  assert.equal((await send('POST', ocrRoute)).status, 202);
  assert.equal(readdirSync(spool).length, 1);

  const commands = [];
  const recognized = [
    'Arbeitspreis brutto: 31,50 ct/kWh',
    'Grundpreis: 9,00 €/Monat',
    'Gültig ab: 01.01.2026',
  ].join('\n');
  await processOcrJobs(spool, async (command, args, options) => {
    commands.push(command);
    assert.ok(options.timeout <= 10_000);
    assert.equal(options.env.OMP_THREAD_LIMIT, '1');
    if (command === 'pdfinfo') return { stdout: 'Pages:          2\n' };
    if (command === 'pdftotext') {
      return { stdout: args.includes('2') ? '' : 'Dieser Vertrag enthält eine Titelseite.' };
    }
    if (command === 'tesseract') {
      assert.ok(args.includes('deu+eng'));
      return { stdout: recognized };
    }
    assert.equal(command, 'pdftoppm');
    assert.ok(args.includes('2400'));
    return { stdout: '' };
  });
  assert.deepEqual(commands, ['pdfinfo', 'pdftotext', 'pdftotext', 'pdftoppm', 'tesseract']);
  const result = await send('GET', ocrRoute);
  assert.equal(result.headers.get('Cache-Control'), 'private, no-store');
  const ready = await result.json();
  assert.equal(ready.state, 'ready');
  assert.equal(ready.revision, revision);
  assert.equal(ready.truncated, false);
  assert.equal(ready.suggestions.pricePerUnit.value, 0.315);
  assert.equal(ready.suggestions.annualBasePrice.value, 108);
  assert.equal(ready.suggestions.validFrom.value, '2026-01-01');
  assert.deepEqual(readdirSync(join(spool, revision + '-power')), ['result.json']);
  assert.equal((await (await send('GET', metersRoute)).json())[0].utilityTariff, null);
  const tariff = { pricePerUnit: 0.315, annualBasePrice: 108, validFrom: '2026-01-01' };
  const saved = await send('PUT', saveRoute, { body: { tariff, ocrRevision: revision } });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).utilityTariff.pricePerUnit, 0.315);

  // The same attached bytes use a new revision after a complete database restore.
  const backup = await (await send('GET', '/api/backup')).json();
  const { previewId } = await (await send('POST', '/api/restore/preview', { body: backup })).json();
  const restored = await send('POST', '/api/restore?confirm=replace', { body: backup, previewId });
  assert.equal(restored.status, 200);
  generation = restored.headers.get('X-Data-Generation');
  const stale = await send('PUT', saveRoute, { body: { tariff, ocrRevision: revision } });
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), { error: 'ocr.stale' });

  assert.equal((await send('PUT', documentRoute, { raw: Buffer.from('%PDF-1.7\nReplacement sample\n%%EOF\n') })).status, 200);
  assert.deepEqual(await (await send('GET', ocrRoute)).json(), { state: 'idle' });
});

test('bounds pages, recovers a claimed job and discards a failed copy', async () => {
  const otherSpool = join(directory, 'queue-limits');
  const meter = { id: 8, kind: 'power' };
  const attach = { uploadedAt: '2026-11-02T10:00:00.000Z', pdf };
  const revision = ocrRevision(meter, attach, 'generation');
  enqueueOcrJob(otherSpool, meter, revision, pdf);
  const job = join(otherSpool, revision + '-power');
  renameSync(join(job, 'input.pdf'), join(job, 'work.pdf'));
  let pages = 0;
  assert.equal(await processOcrJobs(otherSpool, async (command) => {
    if (command === 'pdfinfo') return { stdout: 'Pages: 40\n' };
    assert.equal(command, 'pdftotext');
    pages++;
    return { stdout: 'Die Anlage gilt für Informationen und Vertragsdaten.' };
  }), true);
  assert.equal(pages, 8);
  assert.deepEqual(readOcrJob(otherSpool, meter, revision), { state: 'ready', suggestions: {}, truncated: true, revision });

  const otherRevision = ocrRevision(meter, attach, 'new generation');
  enqueueOcrJob(otherSpool, meter, otherRevision, pdf);
  await processOcrJobs(otherSpool, async () => { throw new Error('test subprocess failure'); });
  assert.deepEqual(readOcrJob(otherSpool, meter, otherRevision), { state: 'failed', revision: otherRevision });
  assert.deepEqual(readdirSync(join(otherSpool, otherRevision + '-power')), ['result.json']);

  const timeoutRevision = ocrRevision(meter, attach, 'timeout');
  enqueueOcrJob(otherSpool, meter, timeoutRevision, pdf);
  const now = Date.now();
  const old = now - OCR_PENDING_AGE - 1000;
  utimesSync(join(otherSpool, timeoutRevision + '-power'), old / 1000, old / 1000);
  assert.deepEqual(readOcrJob(otherSpool, meter, timeoutRevision, now), { state: 'failed', revision: timeoutRevision });
});
