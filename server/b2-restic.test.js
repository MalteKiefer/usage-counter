import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createRestic, validateB2Target } from './b2-restic.js';

const target = {
  region: 'eu-central-003', bucket: 'sample-archive', prefix: 'jobs/usage_1',
  keyIdFile: '/missing/id', applicationKeyFile: '/missing/key', passwordFile: '/missing/password',
};
const job = { ...target, id: 'one', keepLast: 1, keepDaily: 2, keepWeekly: 3, keepMonthly: 0 };
const first = '1'.repeat(64);
const second = '2'.repeat(64);
const snapshot = {
  id: first, time: '2026-02-01T10:00:00+01:00',
  hostname: 'usage-counter-one', tags: ['usage-counter:one'], paths: ['/usage.db'],
};
const newest = { ...snapshot, id: second, time: '2026-03-01T09:00:00Z' };

async function fixture(t, name = 'one') {
  const root = await mkdtemp(join(tmpdir(), 'usage-restic-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = { keyIdFile: join(root, 'id'), applicationKeyFile: join(root, 'key'), passwordFile: join(root, 'password') };
  await writeFile(files.keyIdFile, 'id-' + name + '\n');
  await writeFile(files.applicationKeyFile, 'key-' + name);
  await writeFile(files.passwordFile, 'test-only-password-' + name + '\r\n');
  const directory = join(root, 'ledger');
  await mkdir(directory, { mode: 0o700 });
  return { job: { ...job, id: name, ...files }, directory };
}

function command(output = '', status = 0, signal = null) {
  const child = new EventEmitter();
  child.stdout = Readable.from([Buffer.from(output)]);
  child.stdout.on('end', () => child.emit('close', status, signal));
  child.kill = () => child.emit('close', null, 'SIGKILL');
  return child;
}

test('only explicit B2 fields survive validation and credentials are loaded only at runtime', async (t) => {
  assert.deepEqual(validateB2Target({ ...job, endpoint: 'file:///tmp/other' }), target);
  const { job: missing } = await fixture(t);
  await rm(missing.keyIdFile);
  const client = createRestic(missing, () => assert.fail('no process without credentials'));
  await assert.rejects(client.init(), { code: 'B2_SECRET', message: 'B2_SECRET' });
  for (const change of [
    { region: 's3.us-west-004' }, { region: 'eu-central-003:8443' }, { region: 'https://example.test' },
    { bucket: 'b2-user' }, { bucket: 'BadBucket' }, { bucket: 'a/bucket' }, { bucket: 'a..bucket' },
    { bucket: '192.0.2.1' }, { bucket: 'short' }, { bucket: 'a'.repeat(64) },
    { prefix: '' }, { prefix: '/' }, { prefix: 'a/../b' }, { prefix: '/absolute' }, { prefix: 'a/' },
    { prefix: 'a//b' }, { prefix: 'a%2fb' }, { prefix: 'a?b' }, { prefix: 'x'.repeat(257) },
    { passwordFile: 'relative' }, { passwordFile: target.keyIdFile }, { applicationKeyFile: '/a/../secret' },
    { keyIdFile: '/run/secrets/\0key' }, { keyIdFile: '' }, { id: '--other' }, { id: 'two,one' },
    { keepLast: 0 }, { keepDaily: -1 }, { keepWeekly: '1' }, { keepMonthly: 0.1 },
  ]) assert.throws(() => createRestic({ ...job, ...change }), { code: 'B2_CONFIG', message: 'B2_CONFIG' });
});

test('each concurrent tenant gets only its own S3 account, password, region and prefix', async (t) => {
  const one = (await fixture(t)).job;
  const two = {
    ...(await fixture(t, 'two')).job, bucket: 'other-archive', region: 'us-west-004', prefix: 'separate',
  };
  const calls = [];
  function start(program, args, options) {
    calls.push({ program, args, options });
    return command('[]');
  }
  const clients = [createRestic(one, start), createRestic(two, start)];
  await Promise.all(clients.map((client) => client.list()));
  assert.equal(calls.length, 2);
  for (const { id, bucket, region, prefix } of [one, two]) {
    const { program, args, options } = calls.find(({ args }) => args.includes('usage-counter:' + id));
    assert.equal(program, 'restic');
    assert.deepEqual(options.env, {
      PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin', TZ: 'UTC',
      RESTIC_REPOSITORY: 's3:https://s3.' + region + '.backblazeb2.com/' + bucket + '/' + prefix,
      AWS_DEFAULT_REGION: region, AWS_ACCESS_KEY_ID: 'id-' + id, AWS_SECRET_ACCESS_KEY: 'key-' + id,
      RESTIC_PASSWORD: 'test-only-password-' + id,
    });
    assert.deepEqual(args, ['--no-cache', '--compression', 'auto', 'snapshots', '--json', '--host', 'usage-counter-' + id,
      '--tag', 'usage-counter:' + id, '--path', '/usage.db']);
    assert.deepEqual(options.stdio, ['ignore', 'pipe', 'ignore']);
    assert.ok(options.timeout > 0);
    assert.equal(options.killSignal, 'SIGKILL');
  }
  await writeFile(two.applicationKeyFile, 'rotated');
  await clients[1].list();
  assert.equal(calls.at(-1).options.env.AWS_SECRET_ACCESS_KEY, 'rotated');
});

test('weak, reused, oversized and multiline secrets stop before spawning restic', async (t) => {
  const { job } = await fixture(t);
  const client = createRestic(job, () => assert.fail('invalid secrets'));
  for (const value of ['', 'short', 'x'.repeat(18), 'multiple\nlines of text', ' two leading spaces', 'a'.repeat(4097)]) {
    await writeFile(job.passwordFile, value);
    await assert.rejects(client.check(), { code: 'B2_SECRET' });
  }
  await writeFile(job.passwordFile, 'this-is-a-test-password');
  await writeFile(job.applicationKeyFile, 'this-is-a-test-password');
  await assert.rejects(client.check(), { code: 'B2_SECRET' });
});

test('only one private regular file is streamed from its staging directory', async (t) => {
  const { job, directory } = await fixture(t);
  const source = join(directory, 'usage.db');
  const calls = [];
  const client = createRestic(job, (program, args, options) => {
    calls.push({ args, options });
    return command(JSON.stringify({ message_type: 'summary', snapshot_id: first, total_files_processed: 1, total_bytes_processed: 3 }));
  });
  await symlink(job.passwordFile, source);
  await assert.rejects(client.backup(directory), { code: 'B2_FAILED' });
  await rm(source);
  await writeFile(source, 'abc', { mode: 0o600 });
  await chmod(directory, 0o755);
  await assert.rejects(client.backup(directory), { code: 'B2_FAILED' });
  await chmod(directory, 0o700);
  assert.equal(await client.backup(directory), first);
  await truncate(source, 1024 ** 3 + 1);
  await assert.rejects(client.backup(directory), { code: 'B2_LIMIT' });
  assert.equal(calls.length, 1);
  const { args, options } = calls[0];
  assert.equal(options.cwd, directory);
  assert.ok(Number.isInteger(options.stdio[0]));
  assert.deepEqual(args.slice(-3), ['--stdin', '--stdin-filename', 'usage.db']);
});

test('restore only accepts full scoped snapshot IDs, never overwrites and cleans up interrupted dumps', async (t) => {
  const { job, directory } = await fixture(t);
  const foreign = 'a'.repeat(64);
  let dumps = 0;
  const client = createRestic(job, (_, args) => {
    if (args.includes('snapshots')) return command(JSON.stringify([
      snapshot, newest, { ...snapshot, id: foreign, hostname: 'other' },
      { ...snapshot, id: foreign, paths: ['/usage.db', '/other'] },
      { ...snapshot, id: foreign, tags: ['usage-counter:one', 'foreign'] },
    ]));
    assert.deepEqual(args.slice(-3), ['dump', first, '/usage.db']);
    return ++dumps === 1 ? command('partial', 3) : command('exact');
  });
  assert.deepEqual(await client.list(), [
    { id: second, time: '2026-03-01T09:00:00.000Z' }, { id: first, time: '2026-02-01T09:00:00.000Z' },
  ]);
  for (const id of ['latest', first.slice(0, 8), foreign]) {
    await assert.rejects(client.restore(id, directory), { code: 'B2_SNAPSHOT' });
  }
  await assert.rejects(client.restore(first, directory), { code: 'B2_FAILED' });
  assert.deepEqual(await readdir(directory), []);
  await client.restore(first, directory);
  await assert.rejects(client.restore(first, directory), { code: 'B2_FAILED' });
  assert.equal(await readFile(join(directory, 'usage.db'), 'utf8'), 'exact');
  assert.equal(dumps, 2);
});

test('retention previews bind exact snapshot IDs and reject loss of all backups or foreign removals', async (t) => {
  const { job } = await fixture(t);
  let group = { keep: [newest], remove: [snapshot] };
  const commands = [];
  const client = createRestic(job, (_, args) => {
    commands.push(args);
    return command(JSON.stringify([group]));
  });
  assert.deepEqual(await client.prune(), [first]);
  assert.deepEqual(commands[0].slice(-6), ['--keep-last', '1', '--keep-daily', '2', '--keep-weekly', '3']);
  await assert.rejects(client.prune(false, [second]), { code: 'B2_CHANGED' });
  assert.deepEqual(await client.prune(false, [first]), [first]);
  for (group of [
    { keep: [], remove: [snapshot] }, { keep: [snapshot], remove: [snapshot] },
    { keep: [newest], remove: [{ ...snapshot, hostname: 'foreign' }] },
    { keep: [newest], remove: [{ ...snapshot, id: 'short' }] },
  ]) await assert.rejects(client.prune(false), { code: 'B2_SNAPSHOT' });
  assert.deepEqual(commands.filter((args) => !args.includes('--dry-run')), [
    ['--no-cache', '--compression', 'auto', 'forget', '--prune', first],
  ]);
});

test('limits, malformed output and operational failures never reveal sensitive context', async (t) => {
  const { job } = await fixture(t);
  for (const [status, code] of [[3, 'B2_FAILED'], [10, 'B2_UNINITIALIZED'], [11, 'B2_LOCKED'], [12, 'B2_PASSWORD']]) {
    const client = createRestic(job, () => command('private detail', status));
    await assert.rejects(client.check(true), { code, message: code });
  }
  await assert.rejects(createRestic(job, () => command('private detail')).list(), { message: 'B2_FAILED' });
  await assert.rejects(createRestic(job, () => { throw new Error(job.passwordFile); }).init(), { message: 'B2_FAILED' });
  await assert.rejects(createRestic(job, () => command('', null, 'SIGKILL')).check(), { code: 'B2_LIMIT' });
  await assert.rejects(createRestic(job, () => command(Buffer.alloc(16 * 1024 ** 2 + 1))).list(), { code: 'B2_LIMIT' });
});
