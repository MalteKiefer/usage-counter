// Offline smoke test. Run with the image's own restic binary and networking disabled.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, open, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createRestic } from '../server/b2-restic.js';

const root = await mkdtemp(join(tmpdir(), 'usage-restic-'));
const repository = join(root, 'repository');
const job = {
  id: 'offline', region: 'us-west-004', bucket: 'offline-check', prefix: 'sample',
  keyIdFile: join(root, 'id'), applicationKeyFile: join(root, 'key'), passwordFile: join(root, 'password'),
  keepLast: 1, keepDaily: 0, keepWeekly: 0, keepMonthly: 0,
};

function localRestic(command, args, options) {
  assert.equal(command, 'restic');
  assert.equal(options.env.RESTIC_REPOSITORY, 's3:https://s3.us-west-004.backblazeb2.com/offline-check/sample');
  return spawn(command, args, {
    ...options,
    env: { PATH: options.env.PATH, RESTIC_REPOSITORY: repository, RESTIC_PASSWORD: options.env.RESTIC_PASSWORD },
  });
}

async function ledger(value) {
  const directory = await mkdtemp(join(root, 'source-'));
  const path = join(directory, 'usage.db');
  const db = new DatabaseSync(path);
  try {
    db.exec('CREATE TABLE readings (value INTEGER)');
    db.prepare('INSERT INTO readings VALUES (?)').run(value);
  } finally {
    db.close();
  }
  await chmod(path, 0o600);
  await writeFile(join(directory, 'unrelated'), 'never include this');
  return directory;
}

try {
  for (const path of [job.keyIdFile, job.applicationKeyFile, job.passwordFile]) {
    await writeFile(path, randomBytes(32).toString('hex'), { mode: 0o600 });
  }
  const client = createRestic(job, localRestic);
  await client.init();
  assert.deepEqual(await client.list(), []);
  const first = await client.backup(await ledger(1));
  const directory = await ledger(2);
  const second = await client.backup(directory);
  const other = createRestic({ ...job, id: 'foreign' }, localRestic);
  const foreign = await other.backup(directory);
  assert.deepEqual((await client.list()).map(({ id }) => id), [second, first]);
  await client.check(true);
  const restored = join(root, 'restore');
  await mkdir(restored, { mode: 0o700 });
  await assert.rejects(client.restore(foreign, restored), { code: 'B2_SNAPSHOT' });
  await client.restore(second, restored);
  assert.deepEqual(await readdir(restored), ['usage.db']);
  const output = await open(join(restored, 'usage.db'), 'r');
  try {
    assert.equal((await output.stat()).mode & 0o777, 0o600);
    assert.deepEqual(await output.readFile(), await readFile(join(directory, 'usage.db')));
  } finally {
    await output.close();
  }
  const review = await client.prune();
  assert.deepEqual(review, [first]);
  await assert.rejects(client.prune(false, [second]), { code: 'B2_CHANGED' });
  assert.deepEqual(await client.prune(false, review), [first]);
  assert.deepEqual((await client.list()).map(({ id }) => id), [second]);
  assert.deepEqual((await other.list()).map(({ id }) => id), [foreign]);
  await client.check();
  await writeFile(job.passwordFile, randomBytes(32).toString('hex'));
  await assert.rejects(client.list(), { code: 'B2_PASSWORD' });
  console.log('Offline restic backup, integrity, restore, retention and password checks passed.');
} finally {
  await rm(root, { recursive: true, force: true });
}
