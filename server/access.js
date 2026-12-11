import { config } from './config.js';
import { db } from './db.js';
import { isId } from './validation.js';
import { samlSigningStatus } from './saml-config.js';

const { mode, adminEmails } = config.access;
const admins = new Set(adminEmails);
export const scopedAccess = mode === 'scoped';
const roleLevels = new Map([['viewer', 1], ['recorder', 2], ['manager', 3]]);

db.exec(`
  CREATE TABLE IF NOT EXISTS object_access (
    object_id INTEGER NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('viewer', 'recorder', 'manager')),
    PRIMARY KEY (object_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS object_access_user ON object_access (user_id);
  CREATE TABLE IF NOT EXISTS disabled_accounts (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS access_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    actor_id INTEGER NOT NULL,
    action TEXT NOT NULL,
    object_id INTEGER,
    subject_id INTEGER
  );
`);

const byUser = db.prepare('SELECT object_id, role FROM object_access WHERE user_id = ?');
const objectRole = db.prepare('SELECT role FROM object_access WHERE object_id = ? AND user_id = ?');
const roleRows = db.prepare('SELECT object_id, user_id, role FROM object_access ORDER BY object_id, user_id');
const objects = db.prepare('SELECT id, name FROM objects ORDER BY id');
const audit = db.prepare('SELECT id, at, actor_id, action, object_id, subject_id FROM access_audit ORDER BY id DESC LIMIT 100');
const putGrant = db.prepare(`
  INSERT INTO object_access (object_id, user_id, role) VALUES (?, ?, ?)
  ON CONFLICT (object_id, user_id) DO UPDATE SET role = excluded.role`);
const removeGrant = db.prepare('DELETE FROM object_access WHERE object_id = ? AND user_id = ?');
const findObject = db.prepare('SELECT id FROM objects WHERE id = ?');
const findUser = db.prepare('SELECT id, email FROM users WHERE id = ? AND issuer = ?');
const adminUsers = db.prepare(`
  SELECT u.id, u.name, u.email, d.user_id IS NOT NULL AS disabled
  FROM users u LEFT JOIN disabled_accounts d ON u.id = d.user_id
  WHERE u.issuer = ? ORDER BY u.email, u.id`);
const revokeUser = db.prepare('DELETE FROM sessions WHERE user_id = ?');
const disableUser = db.prepare('INSERT OR IGNORE INTO disabled_accounts (user_id) VALUES (?)');
const enableUser = db.prepare('DELETE FROM disabled_accounts WHERE user_id = ?');
const dropUserGrants = db.prepare('DELETE FROM object_access WHERE user_id = ?');
const insertAudit = db.prepare('INSERT INTO access_audit (at, actor_id, action, object_id, subject_id) VALUES (?, ?, ?, ?, ?)');
const objectIds = new Map([
  ['object', findObject],
  ['meter', db.prepare('SELECT object_id AS id FROM meters WHERE id = ?')],
  ['reading', db.prepare('SELECT m.object_id AS id FROM readings r JOIN meters m ON m.id = r.meter_id WHERE r.id = ?')],
  ['refill', db.prepare('SELECT m.object_id AS id FROM refills r JOIN meters m ON m.id = r.meter_id WHERE r.id = ?')],
  ['tankLevel', db.prepare('SELECT m.object_id AS id FROM tank_levels t JOIN meters m ON m.id = t.meter_id WHERE t.id = ?')],
]);

const reject = (res, status, error) => res.status(status).json({ error });

export function isAdmin(user) {
  return admins.size ? Boolean(user && admins.has(user.email)) : !scopedAccess;
}

export function requireAdmin(req, res, next) {
  if (isAdmin(req.user)) return next();
  return reject(res, 403, 'auth.adminRequired');
}

export function recordAccessAudit(user, action, { objectId = null, subjectId = null } = {}) {
  if (user) insertAudit.run(Date.now(), user.id, action, objectId, subjectId);
}

export function visibleObjects(user, objects) {
  if (isAdmin(user)) return objects;
  if (!scopedAccess) return objects;
  const roles = new Map(byUser.all(user.id).map((row) => [row.object_id, row.role]));
  return objects.filter((object) => roles.has(object.id)).map((object) => ({ ...object, role: roles.get(object.id) }));
}

function permits(user, source, id, role) {
  const target = isId(id) ? objectIds.get(source).get(id) : null;
  const currentRole = target ? objectRole.get(target.id, user.id)?.role : null;
  return roleLevels.get(currentRole) >= roleLevels.get(role);
}

export function requireObjectAccess(source, role) {
  return (req, res, next) => {
    if (!scopedAccess || isAdmin(req.user) || permits(req.user, source, Number(req.params.id), role)) return next();
    return reject(res, 404, 'not_found');
  };
}

export function requireReadingBatchAccess(req, res, next) {
  if (!scopedAccess || isAdmin(req.user)) return next();
  const items = Array.isArray(req.body) ? req.body : [req.body];
  if (items.every((item) => permits(req.user, 'meter', item?.meter_id, 'recorder'))) return next();
  return reject(res, 404, 'not_found');
}

export function accessTransaction(callback) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = callback();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

// The login gate and Origin check are mounted before these routes.
export function addAdminRoutes(router, requireLogin) {
  router.get('/api/admin/access', requireLogin, requireAdmin, (req, res) => {
    const users = adminUsers.all(req.user.issuer)
      .map((user) => ({
        ...user,
        disabled: Boolean(user.disabled),
        admin: isAdmin(user),
        canDisable: user.id !== req.user.id && !admins.has(user.email),
      }));
    const ids = new Set(users.map((user) => user.id));
    res.json({
      mode,
      users,
      objects: objects.all(),
      audit: audit.all(),
      grants: scopedAccess ? roleRows.all().filter((grant) => ids.has(grant.user_id)) : [],
      saml: config.saml.enabled ? samlSigningStatus(config.saml) : null,
    });
  });

  for (const method of ['put', 'delete']) {
    router[method]('/api/admin/access/:objectId/:userId', requireLogin, requireAdmin, (req, res) => {
      if (!scopedAccess) return reject(res, 404, 'not_found');
      const objectId = Number(req.params.objectId);
      const subjectId = Number(req.params.userId);
      const account = isId(subjectId) ? findUser.get(subjectId, req.user.issuer) : null;
      if (!isId(objectId) || !findObject.get(objectId) || !account) return reject(res, 404, 'not_found');
      if (method === 'put' && !roleLevels.has(req.body?.role)) return reject(res, 422, 'auth.invalidRole');
      accessTransaction(() => {
        if (method === 'put') putGrant.run(objectId, subjectId, req.body.role);
        else removeGrant.run(objectId, subjectId);
        recordAccessAudit(req.user, method === 'put' ? 'set_object_access' : 'remove_object_access', { objectId, subjectId });
      });
      return res.status(204).end();
    });
  }

  router.post('/api/admin/users/:id/revoke-sessions', requireLogin, requireAdmin, (req, res) => {
    const subjectId = Number(req.params.id);
    const account = isId(subjectId) ? findUser.get(subjectId, req.user.issuer) : null;
    if (!account) return reject(res, 404, 'not_found');
    accessTransaction(() => {
      revokeUser.run(subjectId);
      recordAccessAudit(req.user, 'revoke_sessions', { subjectId });
    });
    return res.status(204).end();
  });

  router.put('/api/admin/users/:id/disabled', requireLogin, requireAdmin, (req, res) => {
    const subjectId = Number(req.params.id);
    const account = isId(subjectId) ? findUser.get(subjectId, req.user.issuer) : null;
    if (!account) return reject(res, 404, 'not_found');
    const disabled = req.body?.disabled;
    if (typeof disabled !== 'boolean') return reject(res, 422, 'auth.invalidAccountState');
    if (disabled && (account.id === req.user.id || admins.has(account.email))) return reject(res, 409, 'auth.configuredAdmin');
    accessTransaction(() => {
      if (disabled) {
        disableUser.run(subjectId);
        revokeUser.run(subjectId);
        dropUserGrants.run(subjectId);
      } else {
        enableUser.run(subjectId);
      }
      recordAccessAudit(req.user, disabled ? 'disable_account' : 'enable_account', { subjectId });
    });
    return res.status(204).end();
  });
}
