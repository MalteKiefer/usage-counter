import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encryptBackup, readBackup } from './backupFile.js';

const password = 'Synthetic key 🔑 123';
const json = JSON.stringify({ version: 5, data: { objects: [{ name: 'Öl' }], contract_documents: [] } });
const source = new Blob([json], { type: 'application/json' });

test('version 1 files remain readable after later format changes', async () => {
  // Independent AES-GCM fixture with a fixed test salt and IV.
  const fixture = Buffer.from('VUNCYWNrdXA6MQoBAQEBAQEBAQEBAQEBAQEBAgICAgICAgICAgICodssFdIkKPrm7aCHF/jhwOC+Tjbg0/ZtUKXWwd7BYpuQSiI6T8YE', 'base64');
  assert.equal(await readBackup(new Blob([fixture]), password), '{"version":5,"data":{}}');
});

test('encrypted backups use a fresh envelope and open with the original password', async () => {
  const first = await encryptBackup(source, password);
  const second = await encryptBackup(source, password);
  assert.notDeepEqual(await first.bytes(), await second.bytes());
  assert.equal(await readBackup(first), null);
  assert.equal(await readBackup(first, password), json);
  assert.equal(await readBackup(second, password), json);
});

test('wrong passwords, tampering and truncated envelopes fail before preview', async () => {
  const backup = await encryptBackup(source, password);
  await assert.rejects(readBackup(backup, 'Wrong password'), /backup.decryptFailed/);
  const bytes = await backup.bytes();
  bytes[bytes.length - 1] ^= 1;
  await assert.rejects(readBackup(new Blob([bytes]), password), /backup.decryptFailed/);
  await assert.rejects(readBackup(backup.slice(0, 30)), /backup.invalidFile/);
  bytes[0] ^= 1;
  await assert.rejects(readBackup(new File([bytes], 'broken.ucbackup')), /backup.invalidFile/);
});

test('legacy JSON remains readable and file limits apply before decryption', async () => {
  assert.equal(await readBackup(source), json);
  assert.equal(await readBackup(new Blob(['\uFEFF  ', json])), '  ' + json);
  await assert.rejects(readBackup(new Blob([new Uint8Array([0xff])])), /backup.invalidFile/);
  await assert.rejects(readBackup({ size: 101 * 1024 * 1024 }), /backup.localLimit/);
  await assert.rejects(encryptBackup(source, 'short'), /backup.passwordLength/);
});
