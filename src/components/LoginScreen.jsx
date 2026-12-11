import { useT } from '../i18n.js';
import { loginFailureKey } from '../lib/login.js';

export default function LoginScreen() {
  const t = useT();
  const failureKey = loginFailureKey(window.location.search);
  return (
    <main className="login card" aria-labelledby="login-title">
      <p className="login-brand">
        <img src="/icons/droplet.svg" alt="" width="26" height="26" />
        {t('app.title')}
      </p>
      <h1 id="login-title">{t('login.title')}</h1>
      <p className="muted">{t('login.hint')}</p>
      {failureKey && <div className="banner error" role="alert">{t(failureKey)}</div>}
      <button className="primary" onClick={() => window.location.assign('/auth/login')}>
        {t('login.button')}
      </button>
    </main>
  );
}
