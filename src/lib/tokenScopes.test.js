import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DICTIONARIES } from '../i18n.js';
import { tokenScopes } from './tokenScopes.js';

const ledger = ['ledger:read', 'ledger:write'];
const property = [...ledger, 'documents:read', 'documents:write'];
const personal = [...property, 'preferences:write'];
const admin = [...personal, 'storage:read', 'storage:manage', 'backups:read', 'backups:run', 'backups:manage', 'backups:restore', 'access:manage'];

test('a property selection removes account and administrator scopes, including after a role change', () => {
  assert.deepEqual(tokenScopes(admin, { id: 1 }).allowed, property);
  assert.deepEqual(tokenScopes(admin, { role: 'manager' }).allowed, property);
  assert.deepEqual(tokenScopes(admin, { role: 'recorder' }).allowed, ledger);
  assert.deepEqual(tokenScopes(admin, { role: 'viewer' }).allowed, ['ledger:read']);
});

test('the server determines available scopes and unknown permissions remain unselectable', () => {
  assert.deepEqual(tokenScopes([...admin, 'new:unknown']).allowed, admin);
  assert.deepEqual(tokenScopes(personal).groups.admin, []);
  assert.deepEqual(tokenScopes(['ledger:read'], { role: 'manager' }).allowed, ['ledger:read']);
  for (const dict of Object.values(DICTIONARIES)) {
    for (const scope of admin) assert.ok(dict[`api.scope.${scope}`], scope);
  }
});
