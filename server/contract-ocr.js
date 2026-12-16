import { createHash, randomUUID } from 'node:crypto';
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

export const OCR_FILE_LIMIT = 2 * 1024 * 1024;
export const OCR_RESULT_LIMIT = 16 * 1024;
export const OCR_JOB_NAME = /^[a-f0-9]{64}-(gas|power|water|pellets|firewood)$/;
export const OCR_PENDING_AGE = 15 * 60 * 1000;
const RESULT_AGE = 24 * 60 * 60 * 1000;
const HEARTBEAT = '.worker-heartbeat';
const HEARTBEAT_MAX_AGE = 120_000; // Allow one full 90 second job between updates.
const QUEUE_LIMIT = 6;
const JOB_LIMIT = 64;
const suggestionFields = new Set([
  'pricePerUnit', 'pricePerKwh', 'annualBasePrice', 'validFrom', 'calorificValue',
  'conditionNumber', 'wastewaterPricePerM3', 'wastewaterAnnualBasePrice',
]);

export function prepareOcrSpool(path) {
  if (!isAbsolute(path)) throw new Error('OCR_SPOOL_DIR must be an absolute path');
  const directory = resolve(path);
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const info = lstatSync(directory);
    if (info.isDirectory() && info.uid === process.geteuid?.() && (info.mode & 0o777) === 0o700) {
      return realpathSync(directory);
    }
  } catch {
    // Filesystem errors can contain private paths.
  }
  throw new Error('OCR_SPOOL_DIR must be a private directory owned by the process user with mode 0700');
}

export const ocrSpool = process.env.OCR_SPOOL_DIR ? prepareOcrSpool(process.env.OCR_SPOOL_DIR) : null;

function stat(file) {
  try {
    return lstatSync(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

export function ocrRevision(meter, attachment, generation) {
  return createHash('sha256')
    .update(JSON.stringify([generation, meter.id, meter.kind, attachment.uploadedAt]))
    .update(attachment.pdf)
    .digest('hex');
}

function jobPath(spool, meter, revision) {
  const name = `${revision}-${meter.kind}`;
  if (!OCR_JOB_NAME.test(name)) throw new Error('Invalid OCR job name');
  return join(spool, name);
}

function resultState(job, now) {
  const file = join(job, 'result.json');
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > OCR_RESULT_LIMIT || now - info.mtimeMs > RESULT_AGE) {
      return { state: 'failed' };
    }
    const bytes = Buffer.alloc(info.size);
    if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) return { state: 'failed' };
    const result = JSON.parse(bytes.toString('utf8'));
    if (result?.state !== 'ready' || !result.suggestions || typeof result.suggestions !== 'object' ||
      Array.isArray(result.suggestions)) return { state: 'failed' };
    const suggestions = {};
    for (const [field, suggestion] of Object.entries(result.suggestions)) {
      if (!suggestionFields.has(field) || typeof suggestion?.excerpt !== 'string' || suggestion.excerpt.length > 500) continue;
      const { value, excerpt } = suggestion;
      const valid = field === 'validFrom' ? typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
        : Number.isFinite(value) && value >= 0 && value <= 100_000;
      if (valid) suggestions[field] = { value, excerpt };
    }
    return { state: 'ready', suggestions, truncated: result.truncated === true };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error instanceof SyntaxError) return { state: 'failed' };
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function readOcrJob(spool, meter, revision, now = Date.now()) {
  const job = jobPath(spool, meter, revision);
  const info = stat(job);
  if (!info) return { state: 'idle' };
  if (!info.isDirectory()) return { state: 'failed', revision };
  const result = resultState(job, now);
  if (result) return { ...result, revision };
  return { state: now - info.mtimeMs > OCR_PENDING_AGE ? 'failed' : 'pending', revision };
}

export function collectOcrJobs(spool, now = Date.now(), { prune = true } = {}) {
  const jobs = [];
  for (const entry of readdirSync(spool, { withFileTypes: true })) {
    const match = OCR_JOB_NAME.exec(entry.name);
    if (!match || !entry.isDirectory()) continue;
    const directory = join(spool, entry.name);
    const result = stat(join(directory, 'result.json'));
    const info = stat(directory);
    if (!info) continue;
    if (prune && now - (result ?? info).mtimeMs > (result ? RESULT_AGE : OCR_PENDING_AGE)) {
      rmSync(directory, { recursive: true, force: true });
    } else {
      jobs.push({ directory, kind: match[1], time: info.mtimeMs, done: Boolean(result) });
    }
  }
  return jobs;
}

export function markWorkerAlive(spool) {
  const temporary = join(spool, randomUUID() + '.tmp');
  writeFileSync(temporary, '', { mode: 0o600, flag: 'wx' });
  try {
    renameSync(temporary, join(spool, HEARTBEAT));
  } finally {
    rmSync(temporary, { force: true });
  }
}

// Health probes must not consume work, prune the queue or print document data.
export function ocrHealth(spool, now = Date.now()) {
  const heartbeat = stat(join(spool, HEARTBEAT));
  const age = heartbeat?.isFile() ? now - Math.floor(heartbeat.mtimeMs) : null;
  const jobs = collectOcrJobs(spool, now, { prune: false });
  const pending = jobs.filter(({ done }) => !done);
  const oldest = pending.reduce((age, job) => {
    // Claiming a PDF updates its directory timestamp, but not the PDF timestamp.
    const pdf = stat(join(job.directory, 'input.pdf')) ?? stat(join(job.directory, 'work.pdf'));
    return Math.max(age, now - Math.min(job.time, pdf?.mtimeMs ?? job.time));
  }, 0);
  return {
    ready: age !== null && age >= 0 && age <= HEARTBEAT_MAX_AGE && oldest <= OCR_PENDING_AGE,
    heartbeatAgeSeconds: age === null ? null : Math.floor(age / 1000),
    queueDepth: pending.length,
    oldestPendingSeconds: Math.floor(oldest / 1000),
    failedJobs: jobs.filter(({ done, directory }) => done && resultState(directory, now)?.state === 'failed').length,
  };
}

export function discardOcrJob(spool, meter, revision) {
  rmSync(jobPath(spool, meter, revision), { recursive: true, force: true });
}

export function enqueueOcrJob(spool, meter, revision, pdf) {
  prepareOcrSpool(spool);
  const jobs = collectOcrJobs(spool);
  const existing = readOcrJob(spool, meter, revision);
  if (existing.state === 'pending' || existing.state === 'ready') return existing;
  if (jobs.filter(({ done }) => !done).length >= QUEUE_LIMIT || jobs.length >= JOB_LIMIT) return null;
  const job = jobPath(spool, meter, revision);
  if (existing.state === 'failed') rmSync(job, { recursive: true, force: true });
  try {
    mkdirSync(job, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return readOcrJob(spool, meter, revision);
  }
  try {
    const temporary = join(job, 'input.tmp');
    writeFileSync(temporary, pdf, { mode: 0o600, flag: 'wx' });
    renameSync(temporary, join(job, 'input.pdf'));
    return { state: 'pending', revision };
  } catch (error) {
    rmSync(job, { recursive: true, force: true });
    throw error;
  }
}
