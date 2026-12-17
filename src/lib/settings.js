export const SETTINGS = {
  appearance: 'SlidersHorizontal',
  objects: 'House',
  meters: 'Gauge',
  energy: 'BookOpen',
  documents: 'FileText',
  water: 'Droplets',
  backup: 'DatabaseBackup',
  storage: 'HardDrive',
  jobs: 'Cloud',
  access: 'ShieldCheck',
  api: 'CodeXml',
  account: 'UserRound',
};

export function settingsGroups({ canManage, canBackup, canAdminister, signedIn }) {
  return [
    { sections: ['appearance'] },
    { title: 'consumption', sections: [
      'objects', 'meters', ...(canManage ? ['energy', 'documents'] : []), ...(canBackup ? ['water'] : []),
    ] },
    { title: 'management', sections: [
      ...(canBackup ? ['backup'] : []), ...(canAdminister ? ['storage', 'jobs', 'access'] : []), 'api',
    ] },
    { sections: signedIn ? ['account'] : [] },
  ];
}

const fold = (text) => text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');

export function filterSettings(groups, query, t) {
  const terms = fold(query).trim().split(/\s+/);
  return groups.flatMap(({ sections, title }) => sections.filter((id) => {
    const label = fold([title && t('settingsPage.' + title), t('settingsPage.' + id), t('settingsSearch.' + id)].join(' '));
    return terms.every((term) => label.includes(term) || label.includes(term.replace(/([aou])e/g, '$1')));
  }));
}

export function initials(user) {
  const words = (user.name?.trim() || user.email || '').split(/\s+/);
  return (words[0].slice(0, 1) + (words.length > 1 ? words.at(-1).slice(0, 1) : '')).toUpperCase();
}
