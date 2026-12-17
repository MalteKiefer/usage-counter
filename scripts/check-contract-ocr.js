import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { deflateSync } from 'node:zlib';

const origin = process.env.OCR_TEST_ORIGIN ?? 'http://127.0.0.1:8080';
assert.equal(new URL(origin).hostname, '127.0.0.1');
const restart = process.argv.includes('--check-worker-restart');
function compose(args, options) {
  return process.env.OCR_STANDALONE_COMPOSE === '1'
    ? execFileSync('docker-compose', args, options)
    : execFileSync('docker', ['compose', ...args], options);
}
if (restart) {
  assert.match(process.env.COMPOSE_PROJECT_NAME ?? '', /^usage-counter-ocr-ci-[0-9a-f]{16}$/, 'Requires a disposable CI project');
  assert.equal(process.env.COMPOSE_DISABLE_ENV_FILE, '1');
  assert.equal(process.env.COMPOSE_ENV_FILES, undefined);
  assert.equal(process.env.PGDATA_VOLUME, undefined);
  const bound = compose(['port', 'app', '8081'], { encoding: 'utf8' }).trim();
  assert.equal(origin, 'http://' + bound);
  assert.ok(!process.argv.includes('--native'));
}
const revisions = [];

function pdf(objects) {
  const buffers = [Buffer.from('%PDF-1.4\n')];
  let size = buffers[0].length;
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(size);
    const header = Buffer.from(`${index + 1} 0 obj\n`);
    const content = Buffer.from(object);
    const end = Buffer.from('\nendobj\n');
    buffers.push(header, content, end);
    size += header.length + content.length + end.length;
  }
  buffers.push(Buffer.from(`xref\n0 ${offsets.length}\n0000000000 65535 f \n` +
    offsets.slice(1).map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('') +
    `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${size}\n%%EOF\n`));
  return Buffer.concat(buffers);
}

function stream(contents, attributes = '') {
  return Buffer.concat([
    Buffer.from(`<< /Length ${contents.length} ${attributes} >>\nstream\n`),
    Buffer.from(contents),
    Buffer.from('\nendstream'),
  ]);
}

function page(contents, resources, resourceObject, count = 1) {
  const kids = Array.from({ length: count }, (_, i) => `${i === 0 ? 3 : i + 5} 0 R`);
  const sheet = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << ${resources} >> /Contents 4 0 R >>`;
  return pdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${count} >>`,
    sheet,
    stream(contents),
    resourceObject,
    ...Array(count - 1).fill(sheet),
  ]);
}

function contract(price, count = 1) {
  return page(
    `BT /F1 30 Tf 50 732 Td (Stromtarif) Tj 0 -60 Td (Arbeitspreis: ${price} ct/kWh) Tj 0 -60 Td (Grundpreis: 12,50 EUR/Monat) Tj 0 -60 Td (Vertragsbeginn: 01.11.2026) Tj ET`,
    '/Font << /F1 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    count,
  );
}

function scan(pdfBytes) {
  const args = ['-singlefile', '-scale-to', '1600', '-gray', '-'];
  const native = process.argv.includes('--native');
  const options = { input: pdfBytes, maxBuffer: 4 * 1024 * 1024 };
  const ppm = native ? execFileSync('pdftoppm', args, options)
    : compose(['exec', '-T', 'ocr', 'pdftoppm', ...args], options);
  const header = /^P5\s+(\d+)\s+(\d+)\s+255\n/.exec(ppm.subarray(0, 100).toString('ascii'));
  assert.ok(header, 'Poppler did not return a greyscale image');
  const [, width, height] = header;
  const pixels = ppm.subarray(header[0].length);
  assert.equal(pixels.length, Number(width) * Number(height));
  return page('q 612 0 0 792 0 0 cm /Scan Do Q', '/XObject << /Scan 5 0 R >>',
    stream(deflateSync(pixels), `/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode`));
}

let generation;
async function request(path, method = 'GET', body, status = 200) {
  const headers = { Connection: 'close' };
  if (generation) headers['X-Data-Generation'] = generation;
  if (body !== undefined) headers['Content-Type'] = Buffer.isBuffer(body) ? 'application/pdf' : 'application/json';
  const response = await fetch(origin + path, { method, headers, body: body === undefined || Buffer.isBuffer(body) ? body : JSON.stringify(body) });
  const data = await response.json();
  assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}`);
  generation ??= response.headers.get('X-Data-Generation');
  return data;
}

for (let retry = 0; retry < 40; retry++) {
  if (await fetch(origin + '/api/session').then((r) => r.ok, () => false)) break;
  await delay(500);
}
await request('/api/objects');
assert.ok(generation);
const object = await request('/api/objects', 'POST', { name: 'Synthetic contract OCR', time_zone: 'Europe/Berlin' }, 201);
const meters = `/api/objects/${object.id}/meters`;
const meter = await request(meters, 'POST', { name: 'Power', kind: 'power' }, 201);
const document = `/api/meters/${meter.id}/contract-document`;
const ocr = document + '/ocr';
const tariff = `/api/meters/${meter.id}/utility-tariff`;

async function analyze(bytes, expectedPrice, { truncated = false, stopWorker = false } = {}) {
  await request(document, 'PUT', bytes);
  if (stopWorker) compose(['stop', 'ocr']);
  try {
    await request(ocr, 'POST', undefined, 202);
    if (stopWorker) {
      assert.equal((await request(ocr)).state, 'pending');
      assert.equal((await request(meters))[0].utilityTariff, null);
    }
  } finally {
    if (stopWorker) compose(['start', 'ocr']);
  }
  for (let retry = 0; retry < 60; retry++) {
    const result = await request(ocr);
    assert.notEqual(result.state, 'failed');
    if (result.state === 'ready') {
      assert.equal(result.truncated, truncated);
      assert.equal(result.suggestions.pricePerUnit?.value, expectedPrice, JSON.stringify(result.suggestions));
      assert.equal(result.suggestions.annualBasePrice?.value, 150);
      assert.equal(result.suggestions.validFrom?.value, '2026-11-01');
      assert.equal(typeof result.revision, 'string');
      return result.revision;
    }
    await delay(500);
  }
  assert.fail('OCR did not finish in time');
}

revisions.push(await analyze(contract('35,23', 8), 0.3523));
revisions.push(await analyze(contract('36,00', 9), 0.36, { truncated: true, stopWorker: restart }));
revisions.push(await analyze(scan(contract('42,00')), 0.42));
assert.equal((await request(meters))[0].utilityTariff, null);
assert.equal(new Set(revisions).size, revisions.length);
const values = { pricePerUnit: 0.42, annualBasePrice: 150, validFrom: '2026-11-01' };
await request(tariff, 'PUT', { tariff: values, ocrRevision: revisions[1] }, 409);
const saved = await request(tariff, 'PUT', { tariff: values, ocrRevision: revisions[2] });
assert.equal(saved.utilityTariff.pricePerUnit, 0.42);
if (restart) {
  const health = JSON.parse(compose(['exec', '-T', 'ocr', 'python', '-m', 'backend.ocr_worker', '--healthcheck']));
  assert.equal(health.ready, true);
  assert.equal(health.queueDepth, 0);
  assert.equal(health.failedJobs, 0);
  console.log('Verified queued job across worker downtime, restart and health check.');
}
console.log('Verified text PDF, eight page limit, scanned PDF, unchanged tariff before confirmation, and stale document rejection.');
