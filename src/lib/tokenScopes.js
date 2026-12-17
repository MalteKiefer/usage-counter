// Show only permissions understood by this client and offered by the current account.
const PROPERTY = ['ledger:read', 'ledger:write', 'documents:read', 'documents:write'];
const ACCOUNT = ['preferences:write'];
const ADMIN = ['storage:read', 'storage:manage', 'backups:read', 'backups:run', 'backups:manage', 'backups:restore', 'access:manage'];

export function tokenScopes(available, property) {
  const availableIn = (group) => group.filter((scope) => available.includes(scope));
  const groups = {
    property: availableIn(PROPERTY),
    account: availableIn(ACCOUNT),
    admin: availableIn(ADMIN),
  };
  const allowed = property ? groups.property.filter((scope) => {
    if (scope === 'ledger:write') return property.role !== 'viewer';
    if (scope.startsWith('documents:')) return !property.role || property.role === 'manager';
    return true;
  }) : Object.values(groups).flat();
  return { groups, allowed };
}
