import { useEffect, useRef, useState } from 'react';
import { ApiError, createToken, errorText, fetchTokens, revokeToken } from '../api.js';
import { useT } from '../i18n.js';
import { fmtDateTime } from '../lib/format.js';
import { tokenScopes } from '../lib/tokenScopes.js';
import Icon from './Icon.jsx';
import { useSettingsDetail } from './SettingsDetail.jsx';
import { confirm } from './ConfirmDialog.jsx';
import './ApiSettings.css';

const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;

function timestamp(value) {
  const iso = new Date(value).toISOString();
  return <time dateTime={iso}>{fmtDateTime(iso.slice(0, 16) + 'Z', zone)}</time>;
}

function TokenForm({ available, objects, currentId, onCreated, onClose, stale }) {
  const t = useT();
  const [name, setName] = useState('');
  const [days, setDays] = useState('30');
  const [objectId, setObjectId] = useState(currentId ?? null);
  const [scopes, setScopes] = useState(available.includes('ledger:read') ? ['ledger:read'] : []);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(null);
  useSettingsDetail(t('api.new'), () => { if (!pending) onClose(); });
  const property = objects.find((object) => object.id === objectId);
  const { groups, allowed } = tokenScopes(available, property);
  const valid = name.trim() && scopes.length && scopes.every((scope) => allowed.includes(scope)) &&
    (!objectId || property) && Number.isInteger(Number(days)) && Number(days) >= 1 && Number(days) <= 365;

  function chooseProperty(value) {
    const id = Number(value) || null;
    const target = objects.find((object) => object.id === id);
    const next = tokenScopes(available, target);
    setObjectId(id);
    setScopes(scopes.filter((scope) => next.allowed.includes(scope)));
  }

  async function submit(event) {
    event.preventDefault();
    if (!valid || pending || stale) return;
    if (scopes.some((scope) => groups.admin.includes(scope)) && !await confirm(t('api.adminQuestion'), {
      title: t('api.admin'), confirmLabel: t('api.create'),
    })) return;
    setPending(true);
    setError(null);
    try {
      onCreated(await createToken({ name: name.trim(), expiresInDays: Number(days), objectId, scopes }));
    } catch (failure) {
      setError(failure instanceof ApiError ? errorText(failure, t) : t('api.unknown'));
      setPending(false);
    }
  }

  return <form className="api-form" onSubmit={submit} aria-busy={pending}>
    <fieldset disabled={pending || stale}>
      <legend className="visually-hidden">{t('api.new')}</legend>
      <div className="api-fields">
        <label>{t('api.name')}
          <input required autoFocus autoComplete="off" maxLength={80} value={name}
            placeholder={t('api.example')} onChange={(event) => setName(event.target.value)} />
        </label>
        <label>{t('api.days')}
          <input required type="number" min="1" max="365" value={days}
            onChange={(event) => setDays(event.target.value)} />
        </label>
        <label>{t('object.label')}
          <select value={objectId ?? ''} onChange={(event) => chooseProperty(event.target.value)}>
            <option value="">{t('api.all')}</option>
            {objects.map((object) => <option key={object.id} value={object.id}>{object.name} · #{object.id}</option>)}
          </select>
        </label>
      </div>
      <p className="muted">{t(property ? 'api.bound' : 'api.unbound')}</p>
      {Object.entries(groups).map(([group, values]) => values.length > 0 && (!property || group === 'property') &&
        <fieldset className="api-scope" key={group}>
        <legend>{t(`api.${group}`)}</legend>
        {group === 'admin' && !property && <p className="muted">{t('api.adminHint')}</p>}
        <div className="api-options">
          {values.map((scope) => <label key={scope}>
            <input type="checkbox" disabled={!allowed.includes(scope)} value={scope}
              checked={scopes.includes(scope)} onChange={(event) => setScopes(event.target.checked
                ? [...scopes, scope] : scopes.filter((item) => item !== scope))} />
            <span>{t(`api.scope.${scope}`)}<code>{scope}</code></span>
          </label>)}
        </div>
      </fieldset>)}
    </fieldset>
    {error && <p className="banner error" role="alert">{error}</p>}
    <div className="api-actions">
      <button type="submit" className="primary" disabled={!valid || pending || stale}>{t('api.create')}</button>
      <button type="button" className="ghost" onClick={onClose} disabled={pending}>{t('common.cancel')}</button>
      {!scopes.length && <span className="muted">{t('api.select')}</span>}
    </div>
  </form>;
}

function TokenSecret({ issued, onClose }) {
  const t = useT();
  const field = useRef(null);
  const [message, setMessage] = useState(null);

  async function copy() {
    try {
      await navigator.clipboard.writeText(issued.token);
      setMessage('api.copied');
    } catch {
      field.current?.focus();
      field.current?.select();
      setMessage('api.manual');
    }
  }

  return <div className="api-secret">
    <h3>{t('api.created', { name: issued.details.name })}</h3>
    <p>{t('api.once')}</p>
    <textarea aria-label={t('api.secret')} ref={field} readOnly autoComplete="off" spellCheck={false}
      rows={2} value={issued.token} onFocus={(event) => event.target.select()} />
    <div className="api-actions">
      <button type="button" className="primary" autoFocus onClick={copy}>{t('api.copy')}</button>
      <button type="button" className="ghost" onClick={onClose}>{t('api.dismiss')}</button>
      {message && <span role="status">{t(message)}</span>}
    </div>
  </div>;
}

function TokenList({ tokens, objects, now, onRevoke, disabled }) {
  const t = useT();
  return <ul className="api-list">
    {tokens.map((token) => {
      const object = objects.find((object) => object.id === token.objectId);
      const status = token.revokedAt ? 'revoked' : token.expiresAt <= now ? 'expired' : 'active';
      return <li key={token.id}>
        <div className="api-info">
          <h3>{token.name}</h3>
          <div className="api-meta">
            <code>{token.prefix}…</code>
            <span>{token.objectId ? `${object?.name ?? t('api.unavailable')} · #${token.objectId}` : t('api.all')}</span>
          </div>
          <div className="api-meta">{token.scopes.map((scope) => <code key={scope}>{scope}</code>)}</div>
        </div>
        <dl className="api-dates">
          <div><dt>{t('api.issued')}</dt><dd>{timestamp(token.createdAt)}</dd></div>
          <div><dt>{t(status === 'active' ? 'api.expires' : `api.${status}`)}</dt>
            <dd>{timestamp(token.revokedAt ?? token.expiresAt)}</dd></div>
          <div><dt>{t('api.last')}</dt><dd>{token.lastUsedAt ? timestamp(token.lastUsedAt) : t('api.never')}</dd></div>
        </dl>
        {status === 'active' && <button type="button" className="ghost danger-text" disabled={disabled}
          onClick={() => onRevoke(token)}>{t('api.revoke')}<span className="visually-hidden"> {token.name}</span></button>}
      </li>;
    })}
  </ul>;
}

function TokenManager({ objects, currentId, stale }) {
  const t = useT();
  const [data, setData] = useState(null);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState(null);
  const [editing, setEditing] = useState(false);
  const [issued, setIssued] = useState(null);
  const [revoking, setRevoking] = useState(false);
  const [message, setMessage] = useState(null);
  const [now, setNow] = useState(Date.now);
  const start = useRef(null);

  useEffect(() => {
    const controller = new AbortController();
    fetchTokens(controller.signal).then(setData).catch((failure) => {
      if (!controller.signal.aborted) setError(failure);
    });
    const timer = setInterval(() => setNow(Date.now()), 30000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [revision]);

  function created(result) {
    setEditing(false);
    setIssued(result);
    setData({ ...data, tokens: [result.details, ...data.tokens] });
  }

  function close() {
    setEditing(false);
    setIssued(null);
    requestAnimationFrame(() => start.current?.focus());
  }

  async function revoke(token) {
    if (!await confirm(t('api.revokeQuestion', { name: token.name, prefix: token.prefix }), {
      title: t('api.revokeTitle'), confirmLabel: t('api.revoke'), destructive: true,
    })) return;
    setRevoking(true);
    setError(null);
    setMessage(null);
    try {
      await revokeToken(token.id);
      setData(await fetchTokens());
      setMessage(t('api.revokedName', { name: token.name }));
      requestAnimationFrame(() => start.current?.focus());
    } catch (failure) {
      setData(null);
      setError(failure);
    } finally {
      setRevoking(false);
    }
  }

  const active = [];
  const retired = [];
  for (const token of data?.tokens ?? []) {
    (token.revokedAt || token.expiresAt <= now ? retired : active).push(token);
  }
  const listProps = { now, objects, onRevoke: revoke, disabled: revoking || stale };
  return <section className="api-manager" aria-busy={revoking || (!data && !error)}>
    {!editing && !issued && <div className="settings-heading">
      <h3>{t('api.title')}</h3>
      {data && <button type="button" className="ghost" ref={start} disabled={revoking || stale}
        onClick={() => { setEditing(true); setMessage(null); setError(null); }}><Icon name="Plus" size={14} />{t('api.new')}</button>}
    </div>}
    {!data && !error && <p role="status">{t('app.loading')}</p>}
    {error && <div className="banner error" role="alert">
      {error instanceof ApiError ? errorText(error, t) : t('api.loadFailed')}{' '}
      <button type="button" className="ghost" onClick={() => {
        setData(null); setError(null); setRevision(revision + 1);
      }}>{t('data.reload')}</button>
    </div>}
    {message && <p className="settings-success" role="status">{message}</p>}
    {editing && <TokenForm available={data.availableScopes} objects={objects} currentId={currentId}
      onCreated={created} onClose={close} stale={stale} />}
    {issued && <TokenSecret issued={issued} onClose={close} />}
    {data && !editing && !issued && <>
      {active.length ? <TokenList tokens={active} {...listProps} /> : <p className="muted">{t('api.empty')}</p>}
      {retired.length > 0 && <details>
        <summary>{t('api.history', { count: retired.length })}</summary>
        <TokenList tokens={retired} {...listProps} />
      </details>}
    </>}
  </section>;
}

export default function ApiSettings({ signedIn, objects, currentId, loading, stale }) {
  const t = useT();
  return <div className="api-settings">
    {signedIn ? (objects
      ? <TokenManager objects={objects} currentId={currentId} stale={stale} />
      : loading && <p role="status">{t('app.loading')}</p>)
      : <section><h3 className="settings-heading">{t('api.title')}</h3><p className="muted">{t('api.local')}</p></section>}
    <section className="api-docs">
      <h3 className="settings-heading">{t('api.docs')}</h3>
      <a href="/docs" className="settings-row" target="_blank" rel="noopener noreferrer">
        <span className="settings-tile"><Icon name="BookOpen" /></span>
        <span>Swagger<small className="muted">{t('api.swagger')}</small></span>
        <Icon name="ArrowUpRight" />
      </a>
      <a href="/openapi.json" className="settings-row" target="_blank" rel="noopener noreferrer">
        <span className="settings-tile"><Icon name="FileJson" /></span>
        <span>OpenAPI (JSON)<small className="muted">{t('api.schema')}</small></span>
        <Icon name="ArrowUpRight" />
      </a>
      <p className="muted">{signedIn && t('api.request') + ' '}{t('api.generation')}</p>
    </section>
  </div>;
}
