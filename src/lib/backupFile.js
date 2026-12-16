// Version 1 is a binary envelope. Its header selects the fixed KDF and cipher
// parameters, followed by a fresh salt, IV and ciphertext with a 128 bit tag.
const encoder = new TextEncoder();
const header = encoder.encode('UCBackup:1\n');
const saltLength = 16;
const ivLength = 12;
const payloadOffset = header.length + saltLength + ivLength;
const overhead = payloadOffset + 16;
const maxBytes = 100 * 1024 * 1024;
export const minBackupPasswordLength = 12;

export class BackupFileError extends Error {}

async function deriveKey(password, salt, usage) {
  if (!globalThis.crypto?.subtle) throw new BackupFileError('backup.cryptoUnavailable');
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 600_000, hash: 'SHA-256' },
    key, { name: 'AES-GCM', length: 256 }, false, [usage],
  );
}

export async function encryptBackup(blob, password) {
  if (blob.size > maxBytes) throw new BackupFileError('backup.localLimit');
  if (typeof password !== 'string' || password.trim().length < minBackupPasswordLength) {
    throw new BackupFileError('backup.passwordLength');
  }
  const salt = crypto.getRandomValues(new Uint8Array(saltLength));
  const iv = crypto.getRandomValues(new Uint8Array(ivLength));
  const key = await deriveKey(password, salt, 'encrypt');
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: header },
    key, await blob.arrayBuffer());
  return new Blob([header, salt, iv, ciphertext], { type: 'application/octet-stream' });
}

// Only ask for a password after identifying an encrypted file. The API still
// validates the complete JSON, including backups from older versions.
export async function readBackup(file, password) {
  if (file.size > maxBytes + overhead) throw new BackupFileError('backup.localLimit');
  const prefix = new Uint8Array(await file.slice(0, header.length).arrayBuffer());
  let bytes;
  if (header.every((byte, index) => byte === prefix[index])) {
    if (file.size <= overhead) throw new BackupFileError('backup.invalidFile');
    if (!globalThis.crypto?.subtle) throw new BackupFileError('backup.cryptoUnavailable');
    if (password === undefined) return null;
    const encrypted = new Uint8Array(await file.arrayBuffer());
    const salt = encrypted.subarray(header.length, header.length + saltLength);
    const iv = encrypted.subarray(header.length + saltLength, payloadOffset);
    const key = await deriveKey(password, salt, 'decrypt');
    try {
      bytes = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: header },
        key, encrypted.subarray(payloadOffset));
    } catch {
      throw new BackupFileError('backup.decryptFailed');
    }
  } else {
    if (file.size > maxBytes) throw new BackupFileError('backup.localLimit');
    if (/\.ucbackup$/i.test(file.name)) throw new BackupFileError('backup.invalidFile');
    bytes = await file.arrayBuffer();
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new BackupFileError('backup.invalidFile');
  }
  if (!/^\s*\{/.test(text)) throw new BackupFileError('backup.invalidFile');
  return text;
}
