import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const directory = mkdtempSync(join(tmpdir(), 'usage-jobs-'));
const dbPath = join(directory, 'test.db');
process.env.DB_PATH = dbPath;
const { createB2Jobs, loadB2Jobs, parseJobs } = await import('./b2-jobs.js');
const { db } = await import('./db.js');
const example = JSON.parse(readFileSync(new URL('../b2-jobs.example.json', import.meta.url)));
const hour = 3600_000;

after(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

test('each job selects its own tenant, bucket and credentials, with no overlapping repositories', () => {
  const [first, second] = example;
  assert.deepEqual(loadB2Jobs(''), []);
  assert.throws(() => loadB2Jobs('./relative.json'), /B2_JOBS_FILE/);
  const file = join(directory, 'jobs.json');
  writeFileSync(file, JSON.stringify(example));
  const alias = join(directory, 'linked.json');
  symlinkSync(file, alias);
  assert.throws(() => loadB2Jobs(alias), /B2_JOBS_FILE/);
  assert.throws(() => loadB2Jobs(directory), /B2_JOBS_FILE/);
  const large = join(directory, 'large.json');
  writeFileSync(large, JSON.stringify(example) + ' '.repeat(128 * 1024));
  assert.throws(() => loadB2Jobs(large), /B2_JOBS_FILE/);
  const jobs = loadB2Jobs(file);
  assert.deepEqual(jobs, example);
  assert.doesNotThrow(() => parseJobs([first, { ...first, id: 'alternate', prefix: first.prefix + '2' }]));
  for (const extra of [{ ...second, id: first.id }, { ...first, id: 'same' },
    { ...first, id: 'parent', prefix: 'usage-counter' }, { ...first, id: 'child', prefix: first.prefix + '/child' },
    { ...second, intervalHours: -1 }, { ...second, keepLast: 0 }, { ...second, keepMonthly: 1.5 },
    { ...second, autoPrune: 'true' }, { ...second, password: 'no inline passwords' }]) {
    assert.throws(() => parseJobs([first, extra]));
  }
});

function fixture(overrides = {}) {
  const jobs = parseJobs(example.map((value) => ({ ...value, ...overrides })));
  const files = new Map();
  const calls = [];
  let at = Date.UTC(2026, 11, 1);
  const state = { ids: [], offline: null, blocked: false, failCheck: false };
  function restic(job) {
    return {
      async init() { calls.push(['init', job.id]); },
      async backup(dir) {
        calls.push(['backup', job.id]);
        if (state.offline === job.id) throw new Error('confidential');
        const id = String(files.size + 1).padStart(64, '0');
        files.set(id, { job: job.id, bytes: readFileSync(join(dir, 'usage.db')) });
        return id;
      },
      async list() {
        return Array.from(files, ([id, file]) => ({ id, job: file.job })).filter((row) => row.job === job.id);
      },
      async restore(id, dir) {
        const file = files.get(id);
        if (!file || file.job !== job.id) throw new Error('unavailable');
        writeFileSync(join(dir, 'usage.db'), file.bytes, { mode: 0o600 });
      },
      async check(full = false) {
        if (state.failCheck) throw new Error('failed check');
        calls.push(['check', full]);
      },
      async prune(dryRun, ids) {
        if (!dryRun) calls.push(['delete', job.id, ids]);
        return [...state.ids];
      },
    };
  }
  const restart = () => createB2Jobs({ jobs, db, dbPath, restic, now: () => at, blocked: () => state.blocked });
  return { ...restart(), restart, calls, state, advance: (elapsed) => { at += elapsed; } };
}

test('scheduler persists independent schedules, isolates a failed account, serializes jobs and cleans staging', async () => {
  const f = fixture();
  f.state.offline = 'daily';
  await assert.rejects(f.tick(), { code: 'b2.failed' });
  assert.equal(f.status().jobs[0].overdue, true);
  assert.doesNotMatch(JSON.stringify(f.status()), /confidential|keyId|key-id|password|application-key/);
  const running = f.tick();
  assert.ok(f.status().busy);
  await assert.rejects(f.run('daily', 'backup'), { code: 'b2.busy' });
  await running;
  const restarted = f.restart();
  await restarted.tick();
  assert.deepEqual(f.calls, [['backup', 'daily'], ['backup', 'weekly'], ['check', false]]);
  f.advance(hour);
  f.state.offline = null;
  await restarted.tick();
  assert.equal(restarted.status().jobs[0].overdue, false);
  assert.equal(restarted.status().jobs[0].nextRun - restarted.status().jobs[0].lastSuccess, 24 * hour);
  f.state.blocked = true;
  await assert.rejects(restarted.run('daily', 'test'), { code: 'b2.busy' });
  assert.equal(readdirSync(directory).some((name) => name.startsWith('.b2-stage-')), false);
});

test('manual jobs restore only reviewed ledger JSON from their own full snapshot and recheck access', async () => {
  const f = fixture({ intervalHours: 0 });
  await f.tick();
  assert.equal(f.calls.length, 0);
  db.exec("INSERT INTO objects(name) VALUES ('Original')");
  await f.run('daily', 'init');
  await f.run('daily', 'backup');
  await f.run('daily', 'check');
  assert.deepEqual(f.calls.at(-1), ['check', true]);
  db.exec("UPDATE objects SET name = 'Current'");
  const { snapshots } = await f.run('daily', 'list');
  const body = { snapshotId: snapshots[0].id };
  const restored = JSON.parse(await f.run('daily', 'restore', body));
  assert.equal(restored.data.objects[0].name, 'Original');
  assert.equal(db.prepare('SELECT name FROM objects').get().name, 'Current');
  await assert.rejects(f.run('weekly', 'restore', body), { code: 'b2.failed' });
  await assert.rejects(f.run('daily', 'restore', body, 1, () => false), { code: 'b2.unavailable' });
  await assert.rejects(f.run('daily', 'restore', { snapshotId: 'latest' }), { code: 'b2.invalid' });
  assert.equal(readdirSync(directory).some((name) => name.startsWith('.b2-stage-')), false);
});

test('prune confirms exact IDs once for the same job, actor and short lived preview', async () => {
  const f = fixture();
  const plan = async () => ({ ...await f.run('daily', 'prune-preview', {}, 42), confirm: 'prune' });
  const denied = { code: 'b2.previewChanged' };
  f.state.ids = ['a'.repeat(64)];
  const first = await plan();
  await assert.rejects(f.run('weekly', 'prune', first, 42), denied);
  await assert.rejects(f.run('daily', 'prune', first, 43), denied);
  f.advance(hour);
  await assert.rejects(f.run('daily', 'prune', first, 42), denied);
  const outdated = await plan();
  f.state.ids = ['b'.repeat(64)];
  await assert.rejects(f.run('daily', 'prune', outdated, 42), denied);
  const valid = await plan();
  await f.run('daily', 'prune', valid, 42);
  await assert.rejects(f.run('daily', 'prune', valid, 42), denied);
  assert.deepEqual(f.calls, [['delete', 'daily', f.state.ids]]);
});

test('automated pruning requires a successful checked upload and preserves the new snapshot', async () => {
  const f = fixture({ autoPrune: true });
  f.state.failCheck = true;
  await assert.rejects(f.run('daily', 'backup'), { code: 'b2.failed' });
  f.state.failCheck = false;
  f.state.ids = ['2'.padStart(64, '0')];
  await assert.rejects(f.run('daily', 'backup'), { code: 'b2.failed' });
  assert.equal(f.calls.some(([op]) => op === 'delete'), false);
  await f.run('daily', 'backup');
  assert.deepEqual(f.calls.at(-1), ['delete', 'daily', f.state.ids]);
});
