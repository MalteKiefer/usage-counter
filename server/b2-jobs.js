import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, mkdtempSync, openSync, readSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createRestic, validateB2Target } from './b2-restic.js';
import { createSnapshot, readSnapshotLedger } from './b2-snapshot.js';

const HOUR = 3600_000;
const options = new Set([
  'id', 'tenant', 'bucket', 'prefix', 'region', 'keyIdFile', 'applicationKeyFile', 'passwordFile',
  'intervalHours', 'keepLast', 'keepDaily', 'keepWeekly', 'keepMonthly', 'autoPrune',
]);

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

export function parseJobs(input) {
  if (!Array.isArray(input) || !input.length || input.length > 64) fail('b2.invalid');
  const jobs = [];
  for (const raw of input) {
    if (!raw || typeof raw !== 'object' || Object.keys(raw).some((key) => !options.has(key))) fail('b2.invalid');
    const { id, tenant = null, intervalHours = 24, keepLast = 7, keepDaily = 7, keepWeekly = 4,
      keepMonthly = 12, autoPrune = false } = raw;
    if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(id) ||
        (tenant !== null && (typeof tenant !== 'string' || !tenant.trim() || tenant.length > 80 || /\p{C}/u.test(tenant))) ||
        typeof autoPrune !== 'boolean' || !Number.isInteger(intervalHours) || intervalHours < 0 || intervalHours > 8760 ||
        keepLast < 1 || ![keepLast, keepDaily, keepWeekly, keepMonthly].every((v) =>
          Number.isInteger(v) && v >= 0 && v <= 10000)) fail('b2.invalid');
    const target = validateB2Target(raw);
    const path = target.prefix + '/';
    if (jobs.some((job) => job.id === id || (target.bucket === job.bucket &&
      (path.startsWith(job.prefix + '/') || (job.prefix + '/').startsWith(path))))) fail('b2.invalid');
    jobs.push({ id, tenant, ...target, intervalHours, keepLast, keepDaily, keepWeekly, keepMonthly, autoPrune });
  }
  return jobs;
}

export function loadB2Jobs(file) {
  if (!file) return [];
  try {
    if (!isAbsolute(file)) fail('b2.invalid');
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || !info.size || info.size > 128 * 1024) fail('b2.invalid');
      const buffer = Buffer.alloc(info.size + 1);
      const n = readSync(fd, buffer);
      if (n !== info.size) fail('b2.invalid');
      const json = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, n));
      return parseJobs(JSON.parse(json));
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new Error('B2_JOBS_FILE must be an absolute path to a valid job list with distinct IDs and repository prefixes.');
  }
}

// A single worker bounds disk and CPU usage for all jobs. A failed account backs off
// independently. Only operational timestamps and bounded status codes enter SQLite.
export function createB2Jobs({ jobs, db, dbPath, restic = createRestic, now = Date.now, blocked = () => false }) {
  db.exec(`CREATE TABLE IF NOT EXISTS b2_status (
    target TEXT PRIMARY KEY, last_success INTEGER, last_attempt INTEGER,
    action TEXT, finished INTEGER, error TEXT
  )`);
  const read = db.prepare('SELECT * FROM b2_status WHERE target = ?');
  const write = db.prepare(`INSERT INTO b2_status VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(target) DO UPDATE SET last_success = excluded.last_success, last_attempt = excluded.last_attempt,
      action = excluded.action, finished = excluded.finished, error = excluded.error`);
  const target = (j) => createHash('sha256').update(JSON.stringify([j.id, j.region, j.bucket, j.prefix])).digest('hex');
  let active;
  const plans = new Map();

  function status(job) {
    const { id, tenant, region, bucket, prefix, intervalHours, keepLast, keepDaily, keepWeekly, keepMonthly, autoPrune } = job;
    const state = read.get(target(job));
    const lastSuccess = state?.last_success ?? null;
    const due = lastSuccess == null ? 0 : lastSuccess + intervalHours * HOUR;
    const nextRun = intervalHours ? Math.max(due, (state?.last_attempt ?? -HOUR) + HOUR) : null;
    return {
      id, tenant, region, bucket, prefix, intervalHours, keepLast, keepDaily, keepWeekly, keepMonthly, autoPrune,
      lastSuccess, nextRun: nextRun === 0 ? now() : nextRun,
      lastAction: state?.action ?? null, lastAt: state?.finished ?? null, lastError: state?.error ?? null,
      overdue: Boolean(intervalHours && (lastSuccess == null ? state?.last_attempt != null : now() > due + HOUR)),
      busy: active?.id === id ? active.action : null,
    };
  }

  async function staging(task) {
    if (!dbPath || dbPath === ':memory:') fail('b2.unavailable');
    const directory = mkdtempSync(join(dirname(resolve(dbPath)), '.b2-stage-'));
    try {
      return await task(directory);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  async function run(id, action, body = {}, actor = null, authorized = () => true) {
    const job = jobs.find((entry) => entry.id === id);
    if (!job || !['list', 'init', 'test', 'check', 'backup', 'prune-preview', 'prune', 'restore'].includes(action)) {
      fail('b2.invalid');
    }
    if (active || blocked()) fail('b2.busy');
    const previous = read.get(target(job));
    active = { id, action };
    let success = previous?.last_success ?? null;
    let error = null;
    try {
      const repository = restic(job);
      switch (action) {
        case 'init':
          await repository.init();
          break;
        case 'list':
          return { snapshots: await repository.list() };
        case 'test':
        case 'check':
          await repository.check(action === 'check');
          break;
        case 'backup': {
          const snapshot = await staging(async (directory) => {
            await createSnapshot(directory);
            return repository.backup(directory);
          });
          await repository.check();
          if (!(await repository.list()).some((row) => row.id === snapshot)) fail('b2.failed');
          success = now();
          if (job.autoPrune && authorized()) {
            const ids = await repository.prune(true);
            if (ids.includes(snapshot)) fail('b2.failed');
            if (ids.length && authorized()) await repository.prune(false, ids);
          }
          break;
        }
        case 'restore':
          if (typeof body?.snapshotId !== 'string' || !/^[0-9a-f]{64}$/.test(body.snapshotId)) fail('b2.invalid');
          return await staging(async (directory) => {
            await repository.restore(body.snapshotId, directory);
            if (!authorized()) fail('b2.unavailable');
            return readSnapshotLedger(directory);
          });
        case 'prune-preview': {
          const ids = await repository.prune(true);
          const previewId = randomUUID();
          plans.set(id, { ids, previewId, actor, until: now() + 15 * 60_000 });
          return { ids, previewId };
        }
        case 'prune': {
          const plan = plans.get(id);
          if (!plan || plan.actor !== actor || plan.until <= now() || body?.confirm !== 'prune' ||
              plan.previewId !== body.previewId) fail('b2.previewChanged');
          plans.delete(id);
          const ids = await repository.prune(true);
          if (JSON.stringify([...ids].sort()) !== JSON.stringify([...plan.ids].sort()) || !authorized()) fail('b2.previewChanged');
          if (ids.length) await repository.prune(false, ids);
          break;
        }
      }
      return { ok: true };
    } catch (failure) {
      const safe = ['B2_CONFIG', 'B2_SECRET', 'B2_UNINITIALIZED', 'B2_LOCKED', 'B2_PASSWORD', 'B2_SNAPSHOT', 'B2_LIMIT',
        'b2.invalid', 'b2.unavailable', 'b2.previewChanged'];
      error = failure?.code === 'B2_CHANGED' ? 'b2.previewChanged'
        : safe.includes(failure?.code) ? failure.code : 'b2.failed';
      fail(error.startsWith('b2.') ? error : 'b2.failed');
    } finally {
      active = null;
      if (!['list', 'prune-preview'].includes(action) || error) {
        const at = now();
        const attempt = action === 'backup' ? at : previous?.last_attempt ?? null;
        write.run(target(job), success, attempt, action, at, error);
        console.log(JSON.stringify({ event: 'backup.b2', job: id, action, actor, at, lastSuccess: success, error,
          level: error ? 'error' : 'info' }));
      }
    }
  }

  async function tick() {
    if (active || blocked()) return;
    const due = jobs.map(status).filter((entry) => entry.nextRun != null && entry.nextRun <= now())
      .sort((a, b) => a.nextRun - b.nextRun);
    if (due.length) await run(due[0].id, 'backup');
  }

  return { run, tick, get busy() { return Boolean(active); }, status: () => ({ busy: Boolean(active), jobs: jobs.map(status) }) };
}
