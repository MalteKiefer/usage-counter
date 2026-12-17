import { useT } from '../i18n.js';
import { loginFailureKey, loginFailureReference } from '../lib/login.js';

export default function LoginScreen({ provider }) {
  const t = useT();
  const google = provider === 'google-workspace' || provider === 'google-workspace-saml';
  const failureKey = loginFailureKey(window.location.search);
  const reference = failureKey ? loginFailureReference(window.location.search) : null;
  return (
    <main className="login card" aria-labelledby="login-title">
      <p className="login-brand">
        <img src="/icons/droplet.svg" alt="" width="26" height="26" />
        {t('app.title')}
      </p>
      <img className="login-plan" src="/scenes/water2.webp" alt="" />
      <h1 id="login-title">{t('login.title')}</h1>
      <p>{t('login.intro')}</p>
      <p className="muted">{t(google ? 'login.googleHint' : 'login.hint')}</p>
      {failureKey && (
        <div className="banner error" role="alert">
          <div>{t(failureKey)}</div>
          {reference && <small>{t('login.reference', { reference })}</small>}
        </div>
      )}
      <a className="primary" href="/auth/login">
        {t(google ? 'login.googleButton' : 'login.button')}
      </a>
    </main>
  );
}
