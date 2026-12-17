export function defaultDestination(targets, storageId) {
  const available = targets.filter(({ enabled }) => enabled);
  if (storageId) return available.some(({ id }) => id === storageId) ? storageId : '';
  return available.length === 1 ? available[0].id : '';
}

export function destinationError(targets, storageId, prefix) {
  const target = targets.find(({ id }) => id === storageId);
  if (!target) return 'err.storage.invalidEntry';
  if (!target.enabled) return 'err.storage.disabled';
  const documents = target.prefix.toLowerCase() + '/';
  const backup = prefix.toLowerCase() + '/';
  if (backup.startsWith(documents) || documents.startsWith(backup)) return 'err.storage.overlap';
  return null;
}

export function jobLocation({ provider, storageName, prefix }, t) {
  return [t('storage.' + provider), storageName, prefix].join(' / ');
}
