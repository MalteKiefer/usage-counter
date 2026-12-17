// A registered B2 bucket and a shared storage target have distinct API identities.
export function backupDestinations({ accounts, buckets, targets = [] }, t) {
  return [
    ...targets.map(({ id, name, provider, enabled, prefix }) => ({
      key: 'storage:' + id, storageId: id, enabled, prefix,
      label: name + ' · ' + t('storage.' + provider),
    })),
    ...buckets.map(({ id, accountId, label, name }) => ({
      key: 'bucket:' + id, bucketId: id, enabled: true,
      label: [accounts.find((account) => account.id === accountId)?.name,
        label && label !== name ? label + ' (' + name + ')' : name].filter(Boolean).join(' · '),
    })),
  ];
}

export function defaultDestination(destinations, storageId) {
  const available = destinations.filter(({ enabled }) => enabled);
  if (storageId) return available.find((target) => target.storageId === storageId)?.key ?? '';
  return available.length === 1 ? available[0].key : '';
}

export function jobDestination(destinations, key, prefix) {
  const choice = destinations.find((destination) => destination.key === key);
  if (!choice) return { error: 'err.b2.invalid' };
  if (!choice.enabled) return { error: 'err.storage.disabled' };
  if (!choice.storageId) return { bucketId: choice.bucketId };
  if (choice.prefix) {
    const documents = choice.prefix.toLowerCase() + '/';
    const backup = prefix.toLowerCase() + '/';
    if (backup.startsWith(documents) || documents.startsWith(backup)) return { error: 'err.b2.overlap' };
  }
  return { storageId: choice.storageId };
}

export function jobLocation(job, t) {
  const provider = t('storage.' + (job.provider || 'b2'));
  const name = job.storageId ? job.storageName : [job.tenant, job.bucket].filter(Boolean).join(' / ');
  return [provider, name, job.prefix].filter(Boolean).join(' / ');
}
