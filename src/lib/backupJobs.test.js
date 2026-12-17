import assert from 'node:assert/strict';
import { test } from 'node:test';
import { translator } from '../i18n.js';
import { defaultDestination, destinationError, jobLocation } from './backupJobs.js';

const t = translator('en');
const targets = ['b2', 's3', 'dropbox', 'webdav', 'sftp'].map((provider) => ({
  provider, id: 'target-' + provider, name: 'Home', prefix: 'data/Docs', enabled: true,
}));

test('only registered storage targets can be selected regardless of provider', () => {
  assert.equal(defaultDestination(targets), '');
  for (const { id, provider } of targets) {
    assert.equal(defaultDestination(targets, id), id);
    assert.equal(destinationError(targets, id, 'daily'), null);
    assert.equal(jobLocation({ provider, storageId: id, storageName: 'Home', prefix: 'daily' }, t),
      t('storage.' + provider) + ' / Home / daily');
  }
  assert.equal(destinationError(targets, 'bucket:b2', 'daily'), 'err.storage.invalidEntry');
});

test('disabled or missing destinations cannot silently redirect a job to another target', () => {
  const choices = [{ ...targets[0], enabled: false }, targets[1]];
  assert.equal(defaultDestination(choices), targets[1].id);
  assert.equal(defaultDestination(choices, targets[0].id), '');
  assert.equal(defaultDestination(choices, 'missing'), '');
  assert.equal(destinationError(choices, targets[0].id, 'daily'), 'err.storage.disabled');
  assert.equal(destinationError(choices, 'missing', 'daily'), 'err.storage.invalidEntry');
});

test('the document path cannot contain a backup or be inside one even with different casing', () => {
  for (const { id } of targets) {
    for (const path of ['DATA', 'data/docs', 'Data/DOCS/backups']) {
      assert.equal(destinationError(targets, id, path), 'err.storage.overlap');
    }
    for (const path of ['data/docs-archive', 'data/backups', 'usage-backups/daily']) {
      assert.equal(destinationError(targets, id, path), null);
    }
  }
});
