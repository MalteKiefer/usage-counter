import { execFile } from 'node:child_process';
import { lstatSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { extractTariffSuggestions } from '../src/lib/contractTariff.js';
import { collectOcrJobs, markWorkerAlive, ocrHealth, OCR_FILE_LIMIT, OCR_RESULT_LIMIT, ocrSpool } from './contract-ocr.js';

const runFile = promisify(execFile);
const MAX_PAGES = 8;
const MAX_JOB_TIME = 90_000;
const MAX_TEXT = 64 * 1024;

async function extractPdf(file, scratch, run = runFile) {
  const options = { timeout: 10_000, killSignal: 'SIGKILL', maxBuffer: MAX_TEXT, env: { ...process.env, LC_ALL: 'C', OMP_THREAD_LIMIT: '1' } };
  const end = Date.now() + MAX_JOB_TIME;
  async function command(program, args) {
    const remaining = end - Date.now();
    if (remaining <= 0) throw new Error('OCR timeout');
    return (await run(program, args, { ...options, timeout: Math.min(options.timeout, remaining) })).stdout;
  }
  const info = await command('pdfinfo', [file]);
  const pages = Number(/^Pages:\s+(\d+)\s*$/m.exec(info)?.[1]);
  if (!Number.isSafeInteger(pages) || pages < 1) throw new Error('Unsupported PDF page count');
  const content = [];
  let size = 0;
  for (let page = 1; page <= Math.min(pages, MAX_PAGES); page++) {
    const position = String(page);
    let text = await command('pdftotext', ['-layout', '-enc', 'UTF-8', '-f', position, '-l', position, file, '-']);
    if ((text.match(/[\p{L}\p{N}]/gu)?.length ?? 0) < 24) {
      const prefix = join(scratch, 'page');
      try {
        await command('pdftoppm', ['-f', position, '-l', position, '-singlefile', '-scale-to', '2400', '-gray', '-png', file, prefix]);
        text = await command('tesseract', [prefix + '.png', 'stdout', '-l', 'deu+eng', '--dpi', '240']);
      } finally {
        rmSync(prefix + '.png', { force: true });
      }
    }
    size += Buffer.byteLength(text);
    if (size > MAX_TEXT) throw new Error('OCR text exceeds output limit');
    content.push(text);
  }
  return { text: content.join('\n\n'), truncated: pages > MAX_PAGES };
}

function claim(job) {
  const working = join(job, 'work.pdf');
  try {
    renameSync(join(job, 'input.pdf'), working);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    // The deployment runs one worker. A claimed PDF can be recovered after restart.
    try {
      lstatSync(working);
    } catch (workingError) {
      if (workingError.code !== 'ENOENT') throw workingError;
      return null;
    }
  }
  return working;
}

export async function processOcrJobs(spool, run) {
  for (const { directory, kind, done } of collectOcrJobs(spool).sort((a, b) => a.time - b.time)) {
    if (done) {
      rmSync(join(directory, 'work.pdf'), { force: true });
      continue;
    }
    const working = claim(directory);
    if (!working) continue;
    let result = { state: 'failed' };
    let scratch;
    try {
      scratch = mkdtempSync(join(tmpdir(), 'usage-ocr-'));
      const info = lstatSync(working);
      if (!info.isFile() || info.size < 1 || info.size > OCR_FILE_LIMIT) throw new Error('Invalid OCR input');
      const { text, truncated } = await extractPdf(working, scratch, run);
      result = { state: 'ready', suggestions: extractTariffSuggestions(text, kind), truncated };
    } catch {
      // PDF and helper details may contain sensitive contract data.
    } finally {
      if (scratch) rmSync(scratch, { recursive: true, force: true });
    }
    let body = JSON.stringify(result);
    if (Buffer.byteLength(body) > OCR_RESULT_LIMIT) body = '{"state":"failed"}';
    const temporary = join(directory, 'result.tmp');
    try {
      writeFileSync(temporary, body, { mode: 0o600 });
      renameSync(temporary, join(directory, 'result.json'));
      rmSync(working, { force: true });
    } catch (error) {
      // The app may remove the job directory when its document is replaced or deleted.
      if (error.code !== 'ENOENT') throw error;
    }
    return true;
  }
  return false;
}

async function runWorker() {
  const options = { timeout: 10_000, killSignal: 'SIGKILL', maxBuffer: MAX_TEXT };
  for (const program of ['pdfinfo', 'pdftotext', 'pdftoppm']) {
    await runFile(program, ['-v'], options);
  }
  const { stdout, stderr } = await runFile('tesseract', ['--list-langs'], options);
  const languages = new Set((stdout + '\n' + stderr).split(/\s+/));
  if (!languages.has('deu') || !languages.has('eng')) throw new Error('OCR needs German and English language data');
  markWorkerAlive(ocrSpool);
  let nextHeartbeat = Date.now() + 10_000;
  for (;;) {
    try {
      await processOcrJobs(ocrSpool);
      if (Date.now() >= nextHeartbeat) {
        markWorkerAlive(ocrSpool);
        nextHeartbeat = Date.now() + 10_000;
      }
    } catch (error) {
      // Only include system error codes. Paths and file data are private.
      console.warn('Contract OCR worker could not access its queue', error.code ?? '');
    }
    await sleep(1000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!ocrSpool) throw new Error('OCR_SPOOL_DIR must be configured for the OCR worker');
  if (process.argv[2] === '--healthcheck') {
    try {
      const health = ocrHealth(ocrSpool);
      console.log(JSON.stringify(health));
      if (!health.ready) process.exitCode = 1;
    } catch {
      console.log(JSON.stringify({ ready: false, error: 'queue_unavailable' }));
      process.exitCode = 1;
    }
  } else {
    await runWorker();
  }
}
