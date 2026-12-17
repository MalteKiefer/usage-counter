import { useT } from '../i18n.js';

export default function StorageOptions({ targets }) {
  const t = useT();
  return targets.map(({ id, name, provider, enabled }) => (
    <option key={id} value={id} disabled={enabled === false}>
      {name} · {t('storage.' + provider)}{enabled === false && ' · ' + t('storage.inactive')}
    </option>
  ));
}
