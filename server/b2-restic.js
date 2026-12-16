import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { lstat, open, readdir, unlink } from 'node:fs/promises';
import { isAbsolute, join, normalize } from 'node:path';

const DATABASE = '/usage.db';
const MAX_DATABASE = 1024 ** 3;
const MAX_OUTPUT = 16 * 1024 ** 2;
const MAX_SECRET = 4096;
const READ_FILE = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const validId = (id) => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);

class B2Error extends Error {
  constructor(code = 'B2_FAILED') {
    super(code);
    this.code = code;
  }
}

// Neither filesystem errors nor restic diagnostics are safe for logs or API responses.
function sanitized(operation) {
  return async (...args) => {
    try {
      return await operation(...args);
    } catch (error) {
      throw error instanceof B2Error ? error : new B2Error();
    }
  };
}

export function validateB2Target(raw) {
  const { region, bucket, prefix, keyIdFile, applicationKeyFile, passwordFile } = raw ?? {};
  const files = [keyIdFile, applicationKeyFile, passwordFile];
  if (typeof region !== 'string' || !/^[a-z]{2}-[a-z]{2,16}-\d{3}$/.test(region) ||
      typeof bucket !== 'string' || !/^[a-z0-9][a-z0-9.-]{4,61}[a-z0-9]$/.test(bucket) ||
      /^(b2-|xn--|sthree-|amzn-s3-demo-)|(-s3alias|--ol-s3|\.mrap|--x-s3|--table-s3)$|\.\.|^\d+(\.\d+){3}$/.test(bucket) ||
      typeof prefix !== 'string' || prefix.length > 256 ||
      !prefix.split('/').every((part) => /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(part)) ||
      new Set(files).size !== files.length || !files.every((file) => typeof file === 'string' &&
        isAbsolute(file) && file.length <= 4096 && !file.endsWith('/') && normalize(file) === file && !/\p{Cc}/u.test(file))) {
    throw new B2Error('B2_CONFIG');
  }
  return { region, bucket, prefix, keyIdFile, applicationKeyFile, passwordFile };
}

async function secret(path) {
  const file = await open(path, READ_FILE);
  try {
    const info = await file.stat();
    if (!info.isFile() || !info.size || info.size > MAX_SECRET) throw new B2Error('B2_SECRET');
    const { bytesRead, buffer } = await file.read(Buffer.alloc(info.size + 1));
    const value = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead)).replace(/\r?\n$/, '');
    if (bytesRead !== info.size || !value || value.trim() !== value || /\p{Cc}/u.test(value)) throw new B2Error('B2_SECRET');
    return value;
  } finally {
    await file.close();
  }
}

async function environment(target) {
  const { region, bucket, prefix, keyIdFile, applicationKeyFile, passwordFile } = target;
  const [keyId, key, password] = await Promise.all([keyIdFile, applicationKeyFile, passwordFile].map(secret))
    .catch(() => { throw new B2Error('B2_SECRET'); });
  if (new Set([keyId, key, password]).size !== 3 || [...password].length < 16 || new Set(password).size < 4 ||
      /\s/.test(keyId) || /\s/.test(key)) throw new B2Error('B2_SECRET');
  // No inherited credentials, endpoint overrides, password commands, proxies or debug log settings.
  return {
    PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
    TZ: 'UTC',
    RESTIC_REPOSITORY: 's3:https://s3.' + region + '.backblazeb2.com/' + bucket + '/' + prefix,
    AWS_DEFAULT_REGION: region,
    AWS_ACCESS_KEY_ID: keyId,
    AWS_SECRET_ACCESS_KEY: key,
    RESTIC_PASSWORD: password,
  };
}

async function privateDirectory(directory) {
  if (!isAbsolute(directory)) throw new B2Error();
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) throw new B2Error();
}

async function execute(start, env, args, { cwd, source, destination } = {}) {
  const child = start('restic', ['--no-cache', '--compression', 'auto', ...args], {
    cwd, env, stdio: [source?.fd ?? 'ignore', 'pipe', 'ignore'],
    timeout: 30 * 60_000, killSignal: 'SIGKILL',
  });
  const closed = once(child, 'close').catch(() => [1]);
  const output = [];
  let bytes = 0;
  try {
    for await (const chunk of child.stdout) {
      bytes += chunk.length;
      if (bytes > (destination ? MAX_DATABASE : MAX_OUTPUT)) throw new B2Error('B2_LIMIT');
      if (destination) await destination.writeFile(chunk);
      else output.push(chunk);
    }
  } catch (error) {
    child.kill('SIGKILL');
    await closed;
    throw error;
  }
  const [status, signal] = await closed;
  if (signal === 'SIGKILL') throw new B2Error('B2_LIMIT');
  if (status !== 0) throw new B2Error(({ 10: 'B2_UNINITIALIZED', 11: 'B2_LOCKED', 12: 'B2_PASSWORD' })[status]);
  if (destination && !bytes) throw new B2Error();
  return Buffer.concat(output).toString('utf8').trim();
}

export function createRestic(job, start = spawn) {
  const target = validateB2Target(job);
  const { id, keepLast, keepDaily, keepWeekly, keepMonthly } = job;
  const policy = { last: keepLast, daily: keepDaily, weekly: keepWeekly, monthly: keepMonthly };
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id) || keepLast < 1 ||
      !Object.values(policy).every((n) => Number.isSafeInteger(n) && n >= 0 && n <= 36500)) throw new B2Error('B2_CONFIG');
  const host = 'usage-counter-' + id;
  const tag = 'usage-counter:' + id;
  const labels = ['--host', host, '--tag', tag];
  const scope = [...labels, '--path', DATABASE];
  const keep = Object.entries(policy).flatMap(([unit, n]) => n ? ['--keep-' + unit, String(n)] : []);
  const run = async (args, options) => execute(start, await environment(target), args, options);
  const ours = (snapshot) => snapshot.hostname === host && snapshot.tags?.length === 1 && snapshot.tags[0] === tag &&
    snapshot.paths?.length === 1 && snapshot.paths[0] === DATABASE;

  async function list() {
    const snapshots = JSON.parse(await run(['snapshots', '--json', ...scope]));
    return snapshots.filter(ours).map(({ id, time }) => {
      if (!validId(id) || typeof time !== 'string') throw new B2Error();
      return { id, time: new Date(time).toISOString() };
    }).sort((a, b) => Date.parse(b.time) - Date.parse(a.time));
  }

  async function backup(directory) {
    await privateDirectory(directory);
    const source = await open(join(directory, 'usage.db'), READ_FILE);
    try {
      const info = await source.stat();
      if (!info.isFile() || info.nlink !== 1 || !info.size || info.uid !== process.getuid() || (info.mode & 0o077)) throw new B2Error();
      if (info.size > MAX_DATABASE) throw new B2Error('B2_LIMIT');
      // A private staging directory changes each run. Keep one stable path in restic.
      const output = await run(['backup', '--json', ...labels, '--stdin', '--stdin-filename', 'usage.db'],
        { cwd: directory, source });
      const summary = JSON.parse(output.split('\n').at(-1));
      if (summary.message_type !== 'summary' || summary.total_files_processed !== 1 ||
          summary.total_bytes_processed !== info.size || !validId(summary.snapshot_id)) throw new B2Error();
      return summary.snapshot_id;
    } finally {
      await source.close();
    }
  }

  async function restore(id, directory) {
    if (!validId(id) || !(await list()).some((snapshot) => snapshot.id === id)) throw new B2Error('B2_SNAPSHOT');
    await privateDirectory(directory);
    if ((await readdir(directory)).length) throw new B2Error();
    const path = join(directory, 'usage.db');
    const destination = await open(path, 'wx', 0o600);
    try {
      try {
        await run(['dump', id, DATABASE], { destination });
        await destination.sync();
      } finally {
        await destination.close();
      }
    } catch (error) {
      await unlink(path);
      throw error;
    }
  }

  async function prune(dryRun = true, expectedIds) {
    const output = await run(['forget', '--json', '--dry-run', ...scope, '--group-by', 'host,paths,tags', ...keep]);
    // restic emits no JSON when there are no matching snapshots.
    const groups = output ? JSON.parse(output) : [];
    const ids = groups.flatMap(({ remove, keep }) => {
      if (!remove?.length) return [];
      if (!Array.isArray(keep) || keep.length < keepLast ||
          ![...keep, ...remove].every((item) => ours(item) && validId(item.id)) ||
          new Set([...keep, ...remove].map((item) => item.id)).size !== keep.length + remove.length) {
        throw new B2Error('B2_SNAPSHOT');
      }
      return remove.map((item) => item.id);
    }).sort();
    if (expectedIds !== undefined && (!Array.isArray(expectedIds) || expectedIds.length !== ids.length ||
        !expectedIds.toSorted().every((id, i) => ids[i] === id))) throw new B2Error('B2_CHANGED');
    // Never re-run a retention policy on the write path. Remove only the reviewed full IDs.
    if (dryRun === false && ids.length) await run(['forget', '--prune', ...ids]);
    return ids;
  }

  return {
    init: sanitized(async () => { await run(['init']); }),
    list: sanitized(list),
    backup: sanitized(backup),
    check: sanitized(async (full = false) => { await run(['check', ...(full ? ['--read-data'] : [])]); }),
    prune: sanitized(prune),
    restore: sanitized(restore),
  };
}
