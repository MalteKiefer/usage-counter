// Report the effective policy without account names, hosts, provider URLs or secrets.
export function accessSummary({ access, oidc, saml, allowedHosts, trustedProxyCidrs, auditRetentionDays }) {
  const signIn = oidc.enabled || saml.enabled;
  const warning = !signIn ? 'private_network_required'
    : !access.adminEmails.length ? 'all_accounts_are_administrators' : null;
  return {
    event: 'access.policy', level: warning ? 'warn' : 'info', warning,
    provider: saml.enabled ? 'google-workspace-saml' : oidc.enabled ? oidc.provider : 'none',
    mode: access.mode, namedAdmins: access.adminEmails.length,
    allowedAccounts: oidc.allowedEmails.length, additionalHosts: allowedHosts.length,
    trustedProxies: trustedProxyCidrs.length, auditRetentionDays,
  };
}
