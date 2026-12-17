import { useEffect, useRef, useState } from 'react';
import { errorText, fetchAccess, revokeAccountTokens, revokeSessions, setAccountDisabled, setObjectAccess } from '../api.js';
import { useT } from '../i18n.js';
import { fmtDateTime } from '../lib/format.js';
import Icon from './Icon.jsx';
import { confirm } from './ConfirmDialog.jsx';

export default function AccessSettings() {
  const t = useT();
  const [access, setAccess] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const [userId, setUserId] = useState('');
  const [objectId, setObjectId] = useState('');
  const [role, setRole] = useState('viewer');
  const job = useRef(false);

  useEffect(() => {
    let active = true;
    fetchAccess().then((data) => { if (active) setAccess(data); })
      .catch((failure) => { if (active) setError(failure); });
    return () => { active = false; };
  }, []);

  async function loadOlder() {
    if (job.current) return;
    job.current = true;
    setBusy(true);
    setError(null);
    try {
      const next = await fetchAccess(access.auditBefore);
      setAccess({ ...next, audit: [...access.audit, ...next.audit] });
    } catch (failure) {
      setError(failure);
    } finally {
      job.current = false;
      setBusy(false);
    }
  }

  async function change(action) {
    if (job.current) return;
    job.current = true;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await action();
      setAccess(await fetchAccess());
      setMessage(t('access.updated'));
    } catch (failure) {
      setError(failure);
    } finally {
      job.current = false;
      setBusy(false);
    }
  }

  const saml = access?.saml;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return <section className="access-settings" aria-label={t('access.title')}>
    {!access && !error && <p role="status">{t('app.loading')}</p>}
    {error && <p className="banner error" role="alert">{errorText(error, t)}</p>}
    {message && <p className="banner" role="status">{message}</p>}
    {access && <>
      {access.allAdmins && <p className="banner" role="status">{t('access.allAdmins')}</p>}
      {saml && <section>
        <h3 className="settings-heading">{t('settingsPage.provider')}</h3>
        <div className="settings-row access-method">
          <span className="settings-tile"><Icon name="ShieldCheck" /></span>
          <div>
            Google Workspace
            {!saml.activeKeys || !saml.usableUntil
              ? <p className="banner error" role="alert">{t('access.noSigningKeys')}</p>
              : <p className={saml.expiresSoon ? 'banner error' : 'muted'}>
                {t('access.signing', {
                  count: saml.activeKeys,
                  date: fmtDateTime(saml.usableUntil.slice(0, 16) + 'Z', zone),
                })}
              </p>}
          </div>
          <span className="muted">SAML 2.0</span>
        </div>
      </section>}
      <section>
        <h3 className="settings-heading">{t('access.accounts')}</h3>
        {access.users.length === 0 && <p className="muted">{t('access.noUsers')}</p>}
        {access.users.map((account) => <details key={account.id} className="access-account">
          <summary className="settings-row">
            <span className="settings-tile"><Icon name="UserRound" /></span>
            <span>{account.name}<small className="muted">{account.email}</small></span>
            <span className={account.disabled ? 'danger-text' : 'muted'}>
              {account.disabled ? t('access.disabled') : t(account.admin ? 'settingsPage.admin' : 'settingsPage.member')}
            </span>
            <Icon name="ChevronRight" size={15} />
          </summary>
          <div className="settings-actions">
            <button type="button" className="ghost" disabled={busy} onClick={async () => {
              if (await confirm(t('access.revokeQuestion', { name: account.name }))) {
                await change(() => revokeSessions(account.id));
              }
            }}>{t('access.revoke')}</button>
            {!access.allAdmins && account.activeTokens > 0 && <button type="button" className="ghost danger"
              disabled={busy} onClick={async () => {
                if (await confirm(t('access.tokensQuestion', { name: account.email, count: account.activeTokens }))) {
                  await change(() => revokeAccountTokens(account.id));
                }
              }}>{t('access.tokens', { count: account.activeTokens })}</button>}
            {account.canDisable && <button type="button" className="ghost" disabled={busy} onClick={async () => {
              if (account.disabled || await confirm(t('access.disableQuestion', { name: account.name }))) {
                await change(() => setAccountDisabled(account.id, !account.disabled));
              }
            }}>{t(account.disabled ? 'access.enable' : 'access.disable')}</button>}
          </div>
        </details>)}
      </section>
      {access.mode === 'scoped' && <section>
        <h3 className="settings-heading">{t('access.grants')}</h3>
        <p className="muted">{t('access.scopeHint')}</p>
        <form className="access-grants" onSubmit={(event) => {
          event.preventDefault();
          void change(() => setObjectAccess(Number(objectId), Number(userId), role));
        }}>
          <label className="settings-row">{t('access.user')}<select required value={userId} onChange={(event) => setUserId(event.target.value)}>
            <option value="">{t('access.choose')}</option>
            {access.users.filter((account) => !account.disabled && !account.admin).map((account) =>
              <option key={account.id} value={account.id}>{account.email}</option>)}
          </select></label>
          <label className="settings-row">{t('object.label')}<select required value={objectId} onChange={(event) => setObjectId(event.target.value)}>
            <option value="">{t('access.choose')}</option>
            {access.objects.map((object) => <option key={object.id} value={object.id}>{object.name}</option>)}
          </select></label>
          <label className="settings-row">{t('access.role')}<select value={role} onChange={(event) => setRole(event.target.value)}>
            {['viewer', 'recorder', 'manager'].map((value) => <option key={value} value={value}>{t(`access.role.${value}`)}</option>)}
          </select></label>
          <button type="submit" className="primary" disabled={busy}>{t('object.save')}</button>
        </form>
        {access.grants.map((grant) => <div className="settings-row" key={`${grant.object_id}:${grant.user_id}`}>
          <span>{access.objects.find((object) => object.id === grant.object_id)?.name} · {t(`access.role.${grant.role}`)}
            <small className="muted">{access.users.find((account) => account.id === grant.user_id)?.email}</small>
          </span>
          <button type="button" className="ghost danger-text" disabled={busy} onClick={() =>
            change(() => setObjectAccess(grant.object_id, grant.user_id, null))}>{t('access.remove')}</button>
        </div>)}
      </section>}
      {access.audit?.length > 0 && <details>
        <summary>{t('access.audit')}</summary>
        <ul className="access-audit">
          {access.audit.map((entry) => <li key={entry.id}>
            <time dateTime={new Date(entry.at).toISOString()}>
              {fmtDateTime(new Date(entry.at).toISOString().slice(0, 16) + 'Z', zone)}
            </time>{' · '}{t(`access.audit.${entry.action.replace(/^b2\./, 'storage.')}`)}{' · '}
            {access.users.find(({ id }) => id === entry.actor_id)?.email ?? `#${entry.actor_id}`}
            {entry.object_id && ` · ${t('object.label')} #${entry.object_id}`}
            {entry.subject_id && ` · #${entry.subject_id}`}
            {(entry.old_role || entry.new_role) && <>
              {' · '}{entry.old_role ? t(`access.role.${entry.old_role}`) : '—'}
              {' → '}{entry.new_role ? t(`access.role.${entry.new_role}`) : '—'}
            </>}
            {entry.ledger && <small className="muted"> · {t('access.ledger')} {entry.ledger}</small>}
          </li>)}
        </ul>
        {access.auditBefore && <button type="button" className="ghost" disabled={busy} onClick={loadOlder}>
          {t('access.older')}
        </button>}
      </details>}
    </>}
  </section>;
}
