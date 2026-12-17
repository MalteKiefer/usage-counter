import assert from 'node:assert/strict';
import { test } from 'node:test';
import { translator } from '../i18n.js';
import { backupDestinations, defaultDestination, jobDestination, jobLocation } from './backupJobs.js';

const t = translator('en');
const bucket = { accounts: [{ id: 'a', name: 'East' }], buckets: [{ id: 'b2', name: 'private', accountId: 'a' }] };
const providers = ['b2', 's3', 'dropbox', 'webdav', 'sftp'];
const targets = providers.map((provider) => ({
  provider, id: provider, name: 'Home', prefix: 'data/Docs', enabled: true,
}));

test('backup destinations distinguish each storage provider from direct buckets, even with matching IDs', () => {
  const destinations = backupDestinations({ ...bucket, targets }, t);
  assert.equal(defaultDestination(destinations), '');
  for (const { id, provider } of targets) {
    const key = defaultDestination(destinations, id);
    assert.deepEqual(jobDestination(destinations, key, 'daily'), { storageId: id });
    assert.equal(destinations.find((entry) => entry.key === key).label, 'Home · ' + t('storage.' + provider));
    assert.equal(jobLocation({ provider, storageId: id, storageName: 'Home', prefix: 'daily' }, t),
      t('storage.' + provider) + ' / Home / daily');
  }
  assert.deepEqual(jobDestination(destinations, 'bucket:b2', 'daily'), { bucketId: 'b2' });
});

test('direct B2 destinations still work with responses from earlier versions', () => {
  const destinations = backupDestinations(bucket, t);
  assert.equal(defaultDestination(destinations), 'bucket:b2');
  assert.equal(destinations[0].label, 'East · private');
  assert.equal(jobLocation({ tenant: 'East', bucket: 'private', prefix: 'daily' }, t), 'Backblaze B2 / East / private / daily');
});

test('disabled or missing destinations cannot silently redirect a job to another target', () => {
  const destinations = backupDestinations({ ...bucket, targets: [{ ...targets[0], enabled: false }] }, t);
  assert.equal(defaultDestination(destinations, 'b2'), '');
  assert.equal(defaultDestination(destinations, 'missing'), '');
  assert.deepEqual(jobDestination(destinations, 'storage:b2', 'daily'), { error: 'err.storage.disabled' });
  assert.deepEqual(jobDestination(destinations, 'storage:missing', 'daily'), { error: 'err.b2.invalid' });
});

test('the document path cannot contain a backup or be inside one even with different casing', () => {
  const destinations = backupDestinations({ accounts: [], buckets: [], targets: [targets[1]] }, t);
  const key = defaultDestination(destinations);
  for (const path of ['DATA', 'data/docs', 'Data/DOCS/backups']) {
    assert.deepEqual(jobDestination(destinations, key, path), { error: 'err.b2.overlap' });
  }
  for (const path of ['data/docs-archive', 'data/backups', 'usage-backups/daily']) {
    assert.deepEqual(jobDestination(destinations, key, path), { storageId: 's3' });
  }
});
