import express from 'express';
import rateLimit from 'express-rate-limit';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { db, deserializeMeter } from './db.js';
import { config } from './config.js';
import { isId } from './validation.js';
import { isTankMeter, METER_KINDS, supportsUtilityTariff } from '../src/lib/meters.js';
import { chronologyKey, validTimeZone } from '../src/lib/time.js';
import {
  neighbourError,
  problem,
  nameError,
  serialError,
  tankError,
  tankUnitError,
  densityError,
  gasTariffError,
  utilityTariffError,
  serializeUtilityTariff,
  readingWallNow,
  observationInput,
  validateReading,
  validateRefill,
  validateTankLevel,
} from './rules.js';
import { BackupError, exportBackup, previewBackup, restoreBackup, timeZoneConflict } from './backup.js';
import { dataGeneration, recoveryBackup } from './backup-state.js';
import { acceptsOcrRevision, contractDocumentRouter } from './contract-documents.js';
import { createB2Jobs, loadB2Jobs } from './b2-jobs.js';
import { getEnergyPrices } from './energy-prices.js';
import { applyWaterReadingPlan, inspectWaterReadings, WaterMigrationError } from './water-reading-migration.js';
import { MAX_CSV_ROWS, classifyReadingCsv, exportReadingCsv, insertReadingCsv } from './reading-import.js';
import { authEnabled, authRouter, checkOrigin, loadUser, requireLogin, sessionView } from './auth.js';
import { accessTransaction, auditGrantRemoval, isAdmin, recordAccessAudit, requireAdmin, requireObjectAccess, requireReadingBatchAccess, visibleObjects } from './access.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const app = express();
app.locals.activeWaterMigration = false;
if (config.trustedProxyCidrs.length) app.set('trust proxy', config.trustedProxyCidrs);


// Errors are codes that the client translates; params carry the values for the message.
const sendError = (res, status, code, params) => res.status(status).json({ error: code, params });
const sendProblem = (res, status, found) => sendError(res, status, found.code, found.params);
// Keep generated JSON backups within the same byte limit as restore requests.
const BACKUP_LIMIT_BYTES = config.backupLimitMb * 1024 * 1024;
const ALLOWED_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  '[::1]',
  ...config.allowedHosts,
]);

const stmt = {
  objects: db.prepare('SELECT id, name, time_zone FROM objects ORDER BY id'),
  objectById: db.prepare('SELECT id, name, time_zone FROM objects WHERE id = ?'),
  insertObject: db.prepare('INSERT INTO objects (name, time_zone) VALUES (?, ?)'),
  updateObject: db.prepare('UPDATE objects SET name = ?, time_zone = ? WHERE id = ?'),
  removeObject: db.prepare('DELETE FROM objects WHERE id = ?'),
  metersOf: db.prepare(
    'SELECT id, object_id, kind, name, sub_of, serial, tank_size, tank_unit, tank_density, gas_tariff, utility_tariff FROM meters WHERE object_id = ? ORDER BY id',
  ),
  meterById: db.prepare(
    'SELECT id, object_id, kind, name, sub_of, serial, tank_size, tank_unit, tank_density, gas_tariff, utility_tariff FROM meters WHERE id = ?',
  ),
  insertMeter: db.prepare(
    'INSERT INTO meters (object_id, kind, name, sub_of, serial, tank_size, tank_unit, tank_density) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ),
  updateMeter: db.prepare('UPDATE meters SET name = ?, serial = ?, tank_size = ?, tank_unit = ?, tank_density = ? WHERE id = ?'),
  updateGasTariff: db.prepare('UPDATE meters SET gas_tariff = ? WHERE id = ?'),
  updateUtilityTariff: db.prepare('UPDATE meters SET utility_tariff = ? WHERE id = ?'),
  removeMeter: db.prepare('DELETE FROM meters WHERE id = ?'),
  readingsOf: db.prepare(`
    SELECT r.id, r.meter_id, m.kind, r.read_at, r.meter, r.tank_level, r.note
    FROM readings r JOIN meters m ON m.id = r.meter_id JOIN objects o ON o.id = m.object_id
    WHERE m.object_id = ? ORDER BY chronology_key(r.read_at, o.time_zone), r.id`),
  readingById: db.prepare(`
    SELECT r.id, r.meter_id, m.kind, r.read_at, r.meter, r.tank_level, r.note
    FROM readings r JOIN meters m ON m.id = r.meter_id WHERE r.id = ?`),
  insertReading: db.prepare('INSERT INTO readings (meter_id, read_at, meter, tank_level, note) VALUES (?, ?, ?, ?, ?)'),
  readingBounds: db.prepare(`
    SELECT MAX(meter) FILTER (WHERE chronology_key(read_at, ?) < ?) AS previous,
           MIN(meter) FILTER (WHERE chronology_key(read_at, ?) > ?) AS next
    FROM readings WHERE meter_id = ?`),
  updateReading: db.prepare('UPDATE readings SET meter = ?, note = ? WHERE id = ?'),
  duplicateReading: db.prepare('SELECT 1 FROM readings WHERE meter_id = ? AND chronology_key(read_at, ?) = ?'),
  duplicateTankLevel: db.prepare('SELECT 1 FROM tank_levels WHERE meter_id = ? AND chronology_key(read_at, ?) = ?'),
  removeReading: db.prepare('DELETE FROM readings WHERE id = ?'),
  // Highest fill level ever recorded for a tank, to keep a smaller tank size from cutting it off.
  highestLevel: db.prepare(`
    SELECT MAX(v) AS max FROM (
      SELECT level_after AS v FROM refills WHERE meter_id = ?
      UNION ALL SELECT tank_level FROM readings WHERE meter_id = ?
      UNION ALL SELECT level FROM tank_levels WHERE meter_id = ?)`),
  tankEntries: db.prepare(`
    SELECT (SELECT COUNT(*) FROM refills WHERE meter_id = ?)
      + (SELECT COUNT(*) FROM tank_levels WHERE meter_id = ?)
      + (SELECT COUNT(*) FROM readings WHERE meter_id = ? AND tank_level IS NOT NULL) AS n`),
  refillsOf: db.prepare(`
    SELECT f.id, f.meter_id, f.filled_at, f.meter, f.liters, f.total_eur, f.currency, f.level_after, f.note
    FROM refills f JOIN meters m ON m.id = f.meter_id JOIN objects o ON o.id = m.object_id
    WHERE m.object_id = ? ORDER BY chronology_key(f.filled_at, o.time_zone), f.id`),
  insertRefill: db.prepare(
    'INSERT INTO refills (meter_id, filled_at, meter, liters, total_eur, currency, level_after, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ),
  refillOperation: db.prepare('SELECT refill_id FROM refill_operations WHERE actor_id = ? AND operation_id = ?'),
  rememberRefill: db.prepare('INSERT INTO refill_operations (actor_id, operation_id, refill_id) VALUES (?, ?, ?)'),
  refillById: db.prepare(
    'SELECT id, meter_id, filled_at, meter, liters, total_eur, currency, level_after, note FROM refills WHERE id = ?',
  ),
  refillBounds: db.prepare(`
    SELECT MAX(meter) FILTER (WHERE chronology_key(filled_at, ?) < ?) AS previous,
           MIN(meter) FILTER (WHERE chronology_key(filled_at, ?) > ?) AS next
    FROM refills WHERE meter_id = ? AND meter IS NOT NULL`),
  removeRefill: db.prepare('DELETE FROM refills WHERE id = ?'),
  tankLevelsOf: db.prepare(`
    SELECT t.id, t.meter_id, t.read_at, t.level, t.note
    FROM tank_levels t JOIN meters m ON m.id = t.meter_id JOIN objects o ON o.id = m.object_id
    WHERE m.object_id = ? ORDER BY chronology_key(t.read_at, o.time_zone), t.id`),
  insertTankLevel: db.prepare('INSERT INTO tank_levels (meter_id, read_at, level, note) VALUES (?, ?, ?, ?)'),
  tankLevelById: db.prepare('SELECT id, meter_id, read_at, level, note FROM tank_levels WHERE id = ?'),
  removeTankLevel: db.prepare('DELETE FROM tank_levels WHERE id = ?'),
};


function meterZone(meter) {
  return stmt.objectById.get(meter.object_id).time_zone;
}

function counterBounds(statement, meterId, zone, time, value) {
  const { previous, next } = statement.get(zone, time, zone, time, meterId);
  return neighbourError(previous == null ? null : { meter: previous }, next == null ? null : { meter: next }, value);
}

function checkCounter(meter, date, value) {
  const zone = meterZone(meter);
  const time = chronologyKey(date, zone);
  return counterBounds(stmt.readingBounds, meter.id, zone, time, value) ??
    (isTankMeter(meter) ? counterBounds(stmt.refillBounds, meter.id, zone, time, value) : null);
}

function objectTimeZoneError(zone, object) {
  if (zone == null || zone === object?.time_zone) return null;
  if (!validTimeZone(zone)) return problem('time.zoneInvalid');
  if (!object) return null;
  if (object.time_zone != null) return problem('time.zoneLocked');

  const conflict = timeZoneConflict(zone, stmt.readingsOf.all(object.id),
    stmt.refillsOf.all(object.id), stmt.tankLevelsOf.all(object.id));
  if (!conflict) return null;
  return problem('time.zoneConflict', {
    meter: stmt.meterById.get(conflict.meter_id).name,
    timestamp: conflict.read_at ?? conflict.filled_at,
  });
}

function highestLevel(meterId) {
  return stmt.highestLevel.get(meterId, meterId, meterId).max;
}

function objectOr404(id, res) {
  const object = isId(id) ? stmt.objectById.get(id) : null;
  if (!object) sendError(res, 404, 'object.notFound');
  return object;
}

function removeById(statement, auditAction) {
  return (req, res) => {
    const id = Number(req.params.id);
    if (!isId(id)) {
      return sendError(res, 400, 'id.invalid');
    }
    const remove = () => {
      const result = statement.run(id);
      if (result.changes) recordAccessAudit(req.user, auditAction, { subjectId: id });
      return result;
    };
    if ((req.user ? accessTransaction(remove) : remove()).changes === 0) {
      return sendError(res, 404, 'not_found');
    }
    res.status(204).end();
  };
}

// DNS rebinding: a foreign page can point its own name at 127.0.0.1, so the Host header decides.
app.use((req, res, next) => {
  const rawHost = req.get('Host');
  const host = rawHost && !/[\s\\/@?#]/.test(rawHost) ? URL.parse('http://' + rawHost)?.hostname : null;
  if (!ALLOWED_HOSTS.has(host)) {
    return sendError(res, 403, 'host.forbidden');
  }
  next();
});

app.use((_req, res, next) => {
  res.set({
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
  });
  next();
});

app.use(['/api', '/auth'], (_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});
app.use(checkOrigin);
app.use(['/api', '/auth'], guardMigrationWrites);
app.use(['/api', '/auth'], loadUser);
// Session status stays accessible when sign-in is enabled but nobody is signed in.
app.get('/api/session', (req, res) => {
  if (req.user) res.set('X-Session-Expires-At', String(req.user.expires_at));
  res.set('Cache-Control', 'no-store').json(sessionView(req.user));
});

const GENERATION_HEADER = 'X-Data-Generation';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function guardMigrationWrites(req, res, next) {
  if (!app.locals.activeWaterMigration) return next();
  const authRoute = req.path.toLowerCase().replace(/\/$/, '');
  const writesOnGet = req.baseUrl.toLowerCase() === '/auth' && (authRoute === '/login' || authRoute === '/callback');
  if (writesOnGet || !SAFE_METHODS.has(req.method)) return sendError(res, 503, 'waterMigration.unavailable');
  next();
}

function requireGeneration(req, res, next) {
  if (app.locals.activeWaterMigration && !SAFE_METHODS.has(req.method)) return sendError(res, 503, 'waterMigration.unavailable');
  const generation = dataGeneration();
  res.set(GENERATION_HEADER, generation);
  if (!SAFE_METHODS.has(req.method)) {
    const expected = req.get(GENERATION_HEADER);
    if (!expected) return sendError(res, 428, 'data.generationRequired');
    if (expected !== generation) return sendError(res, 409, 'data.stale');
  }
  next();
}

function sendBackup(res, body, date, label = 'backup') {
  res.set({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Disposition': `attachment; filename="usage-counter-${label}-${date.slice(0, 10)}.json"`,
    'Cache-Control': 'private, no-store',
  });
  res.send(body);
}

function backupResponse(res, action) {
  try {
    return action();
  } catch (error) {
    if (!(error instanceof BackupError)) throw error;
    if (error.code === 'backup.tooLarge') return sendError(res, 413, error.code, error.params);
    if (error.code === 'data.stale' || error.code === 'backup.previewChanged') return sendError(res, 409, error.code, error.params);
    return sendError(res, 422, error.code, error.params);
  }
}

// The route is a fixed application string. Never log URLs, filenames, bodies or database errors.
function monitorRecovery(operation) {
  return (_req, res, next) => {
    res.once('finish', () => {
      const status = res.statusCode;
      console.log(JSON.stringify({ event: 'backup.operation', at: Date.now(), operation, status,
        level: status >= 400 ? 'warn' : 'info' }));
    });
    next();
  };
}

const backupExportLimit = rateLimit({
  limit: 30,
  windowMs: 60_000,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  handler: (_req, res) => sendError(res, 429, 'restore.busy'),
});

app.get('/api/backup', monitorRecovery('export'), requireLogin, requireAdmin, requireGeneration, backupExportLimit, (_req, res) => {
  backupResponse(res, () => sendBackup(res, exportBackup(BACKUP_LIMIT_BYTES), new Date().toISOString()));
});

app.get('/api/backup/recovery', monitorRecovery('recovery'), requireLogin, requireAdmin, requireGeneration, backupExportLimit, (_req, res) => {
  const { body, date } = recoveryBackup();
  if (body == null) return sendError(res, 404, 'backup.recoveryMissing');
  return sendBackup(res, body, date, 'recovery');
});

const restoreLimit = rateLimit({
  limit: 30,
  windowMs: 15 * 60_000,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  handler: (_req, res) => sendError(res, 429, 'restore.busy'),
});
const restoreJson = express.json({
  limit: BACKUP_LIMIT_BYTES,
  inflate: false,
  verify(req, _res, bytes) {
    req.backupDigest = createHash('sha256').update(bytes).digest('hex');
  },
});

function restoreReview(req) {
  return { userId: req.user?.id ?? null, digest: req.backupDigest, previewId: req.get('X-Restore-Preview') };
}

let activeRestore = false;
const b2Jobs = loadB2Jobs(process.env.B2_JOBS_FILE);
export const b2 = b2Jobs.length ? createB2Jobs({
  jobs: b2Jobs, db, dbPath: config.dbPath,
  blocked: () => activeRestore || app.locals.activeWaterMigration,
}) : null;

function admitRestore(req, res, next) {
  if (!req.is('application/json')) return sendError(res, 415, 'request.invalid');
  if (activeRestore || b2?.busy || app.locals.activeWaterMigration) return sendError(res, 429, 'restore.busy');
  activeRestore = true;
  const deadline = setTimeout(() => req.destroy(), 60_000);
  function release() {
    clearTimeout(deadline);
    activeRestore = false;
    res.off('finish', release);
    res.off('close', release);
  }
  res.once('finish', release);
  res.once('close', release);
  next();
}

const restoreGuards = [requireLogin, requireAdmin, requireGeneration];
const restoreBody = [restoreLimit, admitRestore, restoreJson, loadUser, ...restoreGuards];

app.post('/api/restore/preview', monitorRecovery('preview'), ...restoreGuards, ...restoreBody, (req, res) => {
  backupResponse(res, () => res.json(previewBackup(req.body, BACKUP_LIMIT_BYTES, restoreReview(req))));
});

function requireRestoreConfirmation(req, res, next) {
  if (req.query.confirm !== 'replace') return sendError(res, 422, 'restore.unconfirmed');
  next();
}

app.post('/api/restore', monitorRecovery('replace'), ...restoreGuards, requireRestoreConfirmation, ...restoreBody, (req, res) => {
  backupResponse(res, () => {
    const count = restoreBackup(req.body, BACKUP_LIMIT_BYTES, req.get(GENERATION_HEADER), restoreReview(req),
      () => {
        auditGrantRemoval(req.user);
        recordAccessAudit(req.user, 'restore_backup');
      });
    res.set(GENERATION_HEADER, dataGeneration()).json(count);
  });
});

const waterMigrationLimit = rateLimit({
  limit: 20,
  windowMs: 60_000,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  handler: (_req, res) => sendError(res, 429, 'waterMigration.unavailable'),
});
const waterMigrationJson = express.json({ limit: '96kb', inflate: false });

app.get('/api/water-migration', ...restoreGuards, waterMigrationLimit, (_req, res) => {
  res.json(inspectWaterReadings(db));
});

function approveWaterMigration(req, res) {
  // Snapshot creation is asynchronous. Re-read the current session and generation before writing.
  loadUser(req, res, () => {});
  if (authEnabled && !req.user) throw new WaterMigrationError('auth.required');
  if (!isAdmin(req.user)) throw new WaterMigrationError('auth.adminRequired');
  if (req.get(GENERATION_HEADER) !== dataGeneration()) throw new WaterMigrationError('data.stale');
  return req.user?.id ?? null;
}

app.post('/api/water-migration', monitorRecovery('water_migration'), ...restoreGuards, waterMigrationLimit, waterMigrationJson, loadUser, ...restoreGuards,
  async (req, res) => {
    if (activeRestore || b2?.busy || app.locals.activeWaterMigration || !config.dbPath || config.dbPath === ':memory:') {
      return sendError(res, 503, 'waterMigration.unavailable');
    }
    const filename = `usage-counter-before-water-migration-${randomUUID()}.db`;
    const destination = path.join(path.dirname(path.resolve(config.dbPath)), filename);
    app.locals.activeWaterMigration = true;
    try {
      const result = await applyWaterReadingPlan(config.dbPath, req.body?.plan, destination, {
        approve: () => approveWaterMigration(req, res),
      });
      return res.set(GENERATION_HEADER, dataGeneration()).json({ corrected: result.corrected, backup: filename });
    } catch (error) {
      if (!(error instanceof WaterMigrationError)) {
        return sendError(res, 503, 'waterMigration.unavailable');
      }
      switch (error.code) {
        case 'auth.required': return sendError(res, 401, error.code);
        case 'auth.adminRequired': return sendError(res, 403, error.code);
        case 'data.stale':
        case 'waterMigration.reviewChanged': return sendError(res, 409, error.code);
        default: return sendError(res, 422, 'waterMigration.planInvalid');
      }
    } finally {
      app.locals.activeWaterMigration = false;
    }
  });

function readingCsvAction(merge) {
  return (req, res) => {
    const object = objectOr404(Number(req.params.id), res);
    if (!object) return;
    const { rows, confirm, previewId } = req.body ?? {};
    if (!Array.isArray(rows) || rows.length < 1 || rows.length > MAX_CSV_ROWS) {
      return sendError(res, 422, 'csv.rows', { max: MAX_CSV_ROWS });
    }
    const nowWall = readingWallNow(object.time_zone ?? req.get('Time-Zone'));
    if (!merge) return res.json(classifyReadingCsv(object, rows, nowWall, checkCounter).result);
    if (confirm !== 'merge' || typeof previewId !== 'string' || !/^[a-f0-9]{64}$/.test(previewId)) {
      return sendError(res, 422, 'csv.previewRequired');
    }
    const outcome = accessTransaction(() => {
      if (req.get(GENERATION_HEADER) !== dataGeneration()) return { error: 'data.stale' };
      const { result, candidates } = classifyReadingCsv(object, rows, nowWall, checkCounter);
      if (result.conflicts) return { error: 'csv.conflicts' };
      if (result.previewId !== previewId) return { error: 'csv.previewChanged' };
      insertReadingCsv(candidates);
      if (candidates.length) recordAccessAudit(req.user, 'import_readings', { objectId: object.id });
      return { result };
    });
    if (outcome.error) return sendError(res, 409, outcome.error);
    return res.json(outcome.result);
  };
}

const csvJson = express.json({ limit: '512kb', inflate: false });
const csvImportLimit = rateLimit({
  windowMs: 60_000, limit: 20, standardHeaders: 'draft-8', legacyHeaders: false,
});
const requireCsvRecorder = [requireLogin, requireObjectAccess('object', 'recorder'), requireGeneration];
const allowCsvImport = [
  ...requireCsvRecorder, csvImportLimit, csvJson, loadUser, ...requireCsvRecorder,
];
app.post('/api/objects/:id/readings/import/preview', ...allowCsvImport, readingCsvAction(false));
app.post('/api/objects/:id/readings/import', ...allowCsvImport, readingCsvAction(true));

app.use(contractDocumentRouter(requireGeneration));

// All remaining API routes use the default-sized JSON parser.
app.use(express.json());
app.use(['/api', '/auth'], guardMigrationWrites);
if (authEnabled) {
  app.use('/api/admin', loadUser, requireLogin, requireAdmin, requireGeneration);
  // Cloud administration is restricted to explicitly named administrators.
  const cloudLimit = rateLimit({
    limit: 30, windowMs: 60_000, standardHeaders: 'draft-8', legacyHeaders: false,
    handler: (_req, res) => sendError(res, 429, 'b2.busy'),
  });
  app.get('/api/admin/b2', (_req, res) => {
    res.json(b2 && config.access.adminEmails.length ? b2.status() : { jobs: [], busy: false });
  });
  app.post('/api/admin/b2/:id/:action', cloudLimit, async (req, res) => {
    if (!b2 || !config.access.adminEmails.length) return sendError(res, 403, 'b2.unavailable');
    const actor = req.user.id;
    const generation = dataGeneration();
    const authorized = () => {
      loadUser(req, res, () => {});
      return req.user?.id === actor && isAdmin(req.user) && generation === dataGeneration();
    };
    const { id, action } = req.params;
    try {
      const result = await b2.run(id, action, req.body, actor, authorized);
      if (!authorized()) return sendError(res, 401, 'auth.required');
      if (action === 'restore') return res.type('application/json').send(result);
      res.json(result);
    } catch (error) {
      switch (error.code) {
        case 'b2.busy': return sendError(res, 429, error.code);
        case 'b2.invalid': return sendError(res, 422, error.code);
        case 'b2.previewChanged': return sendError(res, 409, error.code);
        case 'b2.unavailable': return sendError(res, 503, error.code);
        default: return sendError(res, 502, 'b2.failed');
      }
    }
  });
  app.use(authRouter);
}
app.use('/api', requireLogin, requireGeneration);

app.get('/api/energy-prices', async (_req, res) => {
  res.json(await getEnergyPrices());
});

// Objects (houses, flats, ...) and their meters. Tanks belong to meters.

app.get('/api/objects', (req, res) => {
  res.json(visibleObjects(req.user, stmt.objects.all()));
});

app.post('/api/objects', requireAdmin, (req, res) => {
  const body = req.body ?? {};
  const error = nameError(body.name) ?? objectTimeZoneError(body.time_zone);
  if (error) return sendProblem(res, 422, error);
  const info = stmt.insertObject.run(body.name.trim(), body.time_zone ?? null);
  res.status(201).json(stmt.objectById.get(Number(info.lastInsertRowid)));
});

app.put('/api/objects/:id', requireObjectAccess('object', 'manager'), (req, res) => {
  const result = accessTransaction(() => {
    const object = objectOr404(Number(req.params.id), res);
    if (!object) return null;
    const name = req.body?.name ?? object.name;
    const zone = req.body?.time_zone ?? object.time_zone;
    const error = nameError(name) ?? objectTimeZoneError(zone, object);
    if (error) return { error };
    stmt.updateObject.run(name.trim(), zone, object.id);
    return { object: stmt.objectById.get(object.id) };
  });
  if (!result) return;
  if (result.error) return sendProblem(res, 422, result.error);
  res.json(result.object);
});

app.delete('/api/objects/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (!objectOr404(id, res)) return;
  const remove = () => {
    auditGrantRemoval(req.user, { objectId: id });
    stmt.removeObject.run(id);
    recordAccessAudit(req.user, 'delete_object', { objectId: id });
  };
  if (req.user) accessTransaction(remove);
  else remove();
  res.status(204).end();
});

app.get('/api/objects/:id/meters', requireObjectAccess('object', 'viewer'), (req, res) => {
  if (!objectOr404(Number(req.params.id), res)) return;
  res.json(stmt.metersOf.all(Number(req.params.id)).map(deserializeMeter));
});

app.post('/api/objects/:id/meters', requireObjectAccess('object', 'manager'), (req, res) => {
  const object = objectOr404(Number(req.params.id), res);
  if (!object) return;
  const body = req.body ?? {};
  let error =
    nameError(body.name) ??
    (METER_KINDS.includes(body.kind) ? null : problem('meter.kind')) ??
    serialError(body.serial, body.kind) ??
    tankError(body.tank_size ?? null, body.kind) ??
    tankUnitError(body.tank_unit, body.kind) ??
    densityError(body.tank_density, body.kind);
  let subOf = null;
  if (!error && body.sub_of != null) {
    const parent = isId(body.sub_of) ? stmt.meterById.get(body.sub_of) : null;
    if (!parent || parent.object_id !== object.id || parent.kind !== 'water' || parent.sub_of != null) {
      error = problem('meter.subNeedsWater');
    } else if (body.kind !== 'water') {
      error = problem('meter.subOnlyWater');
    }
    subOf = parent?.id ?? null;
  }
  if (error) return sendProblem(res, 422, error);
  const info = stmt.insertMeter.run(
    object.id,
    body.kind,
    body.name.trim(),
    subOf,
    body.serial?.trim() || null,
    body.tank_size ?? null,
    body.tank_unit ?? 'l',
    body.tank_density ?? null,
  );
  res.status(201).json(deserializeMeter(stmt.meterById.get(Number(info.lastInsertRowid))));
});

app.put('/api/meters/:id', requireObjectAccess('meter', 'manager'), (req, res) => {
  const meter = isId(Number(req.params.id)) ? stmt.meterById.get(Number(req.params.id)) : null;
  if (!meter) return sendError(res, 404, 'not_found');
  const body = req.body ?? {};
  const name = body.name ?? meter.name;
  const serial = body.serial !== undefined ? body.serial : meter.serial;
  const tankSize = body.tank_size !== undefined ? body.tank_size : meter.tank_size;
  const tankUnit = body.tank_unit !== undefined ? body.tank_unit : meter.tank_unit;
  const density = body.tank_density !== undefined ? body.tank_density : meter.tank_density;
  if (tankUnit === null) return sendError(res, 422, 'tankUnit.invalid');
  const error =
    nameError(name) ??
    serialError(serial, meter.kind) ??
    tankError(tankSize, meter.kind) ??
    tankUnitError(tankUnit, meter.kind) ??
    densityError(density, meter.kind);
  if (error) return sendProblem(res, 422, error);
  if (tankSize != null && meter.gas_tariff != null) {
    return sendError(res, 422, 'gasTariff.removeBeforeTank');
  }
  const hasEntries = stmt.tankEntries.get(meter.id, meter.id, meter.id).n > 0;
  if (tankSize == null && meter.tank_size != null && hasEntries) {
    return sendError(res, 422, 'tank.hasEntries');
  }
  if (tankUnit !== meter.tank_unit && hasEntries) {
    return sendError(res, 422, 'tankUnit.locked');
  }
  const highest = highestLevel(meter.id);
  if (tankSize != null && highest != null && tankSize < highest) {
    return sendError(res, 422, 'tankSize.belowLevel', { level: highest });
  }
  stmt.updateMeter.run(name.trim(), serial?.trim() || null, tankSize, tankUnit, density, meter.id);
  res.json(deserializeMeter(stmt.meterById.get(meter.id)));
});

app.put('/api/meters/:id/gas-tariff', requireObjectAccess('meter', 'manager'), (req, res) => {
  const meter = isId(Number(req.params.id)) ? stmt.meterById.get(Number(req.params.id)) : null;
  if (!meter) return sendError(res, 404, 'not_found');
  if (meter.kind !== 'gas' || isTankMeter(meter)) return sendError(res, 422, 'gasTariff.meter');
  const tariff = req.body?.tariff;
  const error = gasTariffError(tariff, meter);
  if (error) return sendProblem(res, 422, error);
  if (Object.hasOwn(req.body, 'ocrRevision') && !acceptsOcrRevision(meter, req.body.ocrRevision)) {
    return sendError(res, 409, 'ocr.stale');
  }
  stmt.updateGasTariff.run(tariff === null ? null : JSON.stringify(tariff), meter.id);
  res.json(deserializeMeter(stmt.meterById.get(meter.id)));
});

app.put('/api/meters/:id/utility-tariff', requireObjectAccess('meter', 'manager'), (req, res) => {
  const meter = isId(Number(req.params.id)) ? stmt.meterById.get(Number(req.params.id)) : null;
  if (!meter) return sendError(res, 404, 'not_found');
  if (!supportsUtilityTariff(meter)) return sendError(res, 422, 'utilityTariff.meter');
  const tariff = req.body?.tariff;
  const error = utilityTariffError(tariff, meter);
  if (error) return sendProblem(res, 422, error);
  if (Object.hasOwn(req.body, 'ocrRevision') && !acceptsOcrRevision(meter, req.body.ocrRevision)) {
    return sendError(res, 409, 'ocr.stale');
  }
  stmt.updateUtilityTariff.run(serializeUtilityTariff(tariff), meter.id);
  res.json(deserializeMeter(stmt.meterById.get(meter.id)));
});

app.delete('/api/meters/:id', requireObjectAccess('meter', 'manager'), removeById(stmt.removeMeter, 'delete_meter'));

// Readings: one object or an array. An array is saved in one transaction: either all entries or none.

app.get('/api/objects/:id/readings', requireObjectAccess('object', 'viewer'), (req, res) => {
  if (!objectOr404(Number(req.params.id), res)) return;
  res.json(stmt.readingsOf.all(Number(req.params.id)));
});

const csvExportLimit = rateLimit({
  windowMs: 60_000, limit: 10, standardHeaders: 'draft-8', legacyHeaders: false,
});
app.get('/api/objects/:id/readings.csv', requireObjectAccess('object', 'viewer'), csvExportLimit, (req, res) => {
  const object = objectOr404(Number(req.params.id), res);
  if (!object) return;
  const contents = exportReadingCsv(object.id);
  if (contents === null) return sendError(res, 413, 'csv.exportTooLarge');
  return res.type('text/csv').attachment(`usage-counter-object-${object.id}.csv`).send(contents);
});

app.post('/api/readings', requireReadingBatchAccess, (req, res) => {
  const nowWall = readingWallNow(req.get('Time-Zone'));
  const isBatch = Array.isArray(req.body);
  const items = isBatch ? [...req.body] : [req.body ?? {}];
  const meterIds = items.map((item) => item?.meter_id);
  if (new Set(meterIds).size !== meterIds.length) {
    return sendError(res, 422, 'readings.onePerMeter');
  }
  for (const [index, item] of items.entries()) {
    const meter = isId(item?.meter_id) ? stmt.meterById.get(item.meter_id) : null;
    const zone = meter ? meterZone(meter) : null;
    const date = observationInput(item?.read_at, zone);
    const normalized = { ...item, read_at: date.value };
    const error = !meter
      ? problem('meter.unknown')
      : date.error ?? validateReading(normalized, meter, nowWall) ??
        checkCounter(meter, normalized.read_at, normalized.meter);
    if (error) {
      if (!isBatch) return sendProblem(res, 422, error);
      return sendError(res, 422, 'reading.entry', { index: index + 1, cause: error });
    }
    items[index] = normalized;
    if (stmt.duplicateReading.get(meter.id, zone, chronologyKey(normalized.read_at, zone))) {
      return sendError(res, 409, 'reading.duplicate');
    }
  }
  try {
    db.exec('BEGIN');
    const rows = items.map((item) => {
      const info = stmt.insertReading.run(
        item.meter_id,
        item.read_at,
        item.meter,
        item.tank_level ?? null,
        (item.note ?? '').trim(),
      );
      return stmt.readingById.get(Number(info.lastInsertRowid));
    });
    db.exec('COMMIT');
    res.status(201).json(isBatch ? rows : rows[0]);
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK');
    if (err.message.includes('UNIQUE')) {
      return sendError(res, 409, 'reading.duplicate');
    }
    throw err;
  }
});

app.put('/api/readings/:id', requireObjectAccess('reading', 'recorder'), (req, res) => {
  const id = Number(req.params.id);
  const row = isId(id) ? stmt.readingById.get(id) : null;
  if (!row) return sendError(res, 404, 'not_found');
  const meter = stmt.meterById.get(row.meter_id);
  const update = req.body ?? {};
  if ((update.expectedMeter !== undefined && update.expectedMeter !== row.meter) ||
    (update.expectedNote !== undefined && update.expectedNote !== row.note)) {
    return sendError(res, 409, 'reading.changed');
  }
  const next = {
    ...row,
    meter: update.meter === undefined ? row.meter : update.meter,
    note: update.note === undefined ? row.note : update.note,
  };
  const error = validateReading(next, meter, Infinity) ??
    (update.meter === undefined ? null : checkCounter(meter, row.read_at, next.meter));
  if (error) return sendProblem(res, 422, error);
  db.exec('BEGIN IMMEDIATE');
  try {
    stmt.updateReading.run(next.meter, next.note.trim(), id);
    db.prepare(`INSERT INTO reading_corrections
      (reading_id, object_id, changed_at, user_id, old_value, new_value, old_note, new_note)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, meter.object_id, Date.now(), req.user?.id ?? null,
      row.meter, next.meter, row.note, next.note.trim(),
    );
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
  res.json(stmt.readingById.get(id));
});

app.delete('/api/readings/:id', requireObjectAccess('reading', 'manager'), removeById(stmt.removeReading, 'delete_reading'));

// Tanks: refills and gauge values belong to a tank meter (oil, or gas with a tank).

// Returns the meter when it can hold a tank, otherwise responds with an error and returns null.
function tankMeterOr422(id, res) {
  const meter = isId(id) ? stmt.meterById.get(id) : null;
  if (!meter) {
    sendError(res, 404, 'meter.notFound');
    return null;
  }
  if (!isTankMeter(meter)) {
    sendError(res, 422, 'meter.noTank');
    return null;
  }
  return meter;
}

app.get('/api/objects/:id/tank-levels', requireObjectAccess('object', 'viewer'), (req, res) => {
  if (!objectOr404(Number(req.params.id), res)) return;
  res.json(stmt.tankLevelsOf.all(Number(req.params.id)));
});

app.post('/api/meters/:id/tank-levels', requireObjectAccess('meter', 'recorder'), (req, res) => {
  const meter = tankMeterOr422(Number(req.params.id), res);
  if (!meter) return;
  const zone = meterZone(meter);
  const date = observationInput(req.body?.read_at, zone);
  const body = { ...req.body, read_at: date.value };
  const error = date.error ?? validateTankLevel(body, meter.tank_size, readingWallNow(req.get('Time-Zone')));
  if (error) return sendProblem(res, 422, error);
  if (stmt.duplicateTankLevel.get(meter.id, zone, chronologyKey(body.read_at, zone))) {
    return sendError(res, 409, 'tankLevel.duplicate');
  }
  try {
    const info = stmt.insertTankLevel.run(meter.id, body.read_at, body.level, (body.note ?? '').trim());
    res.status(201).json(stmt.tankLevelById.get(Number(info.lastInsertRowid)));
  } catch (err) {
    if (err.message.includes('UNIQUE')) {
      return sendError(res, 409, 'tankLevel.duplicate');
    }
    throw err;
  }
});

app.delete('/api/tank-levels/:id', requireObjectAccess('tankLevel', 'manager'), removeById(stmt.removeTankLevel, 'delete_tank_level'));

app.get('/api/objects/:id/refills', requireObjectAccess('object', 'viewer'), (req, res) => {
  if (!objectOr404(Number(req.params.id), res)) return;
  res.json(stmt.refillsOf.all(Number(req.params.id)));
});

app.post('/api/meters/:id/refills', requireObjectAccess('meter', 'recorder'), (req, res) => {
  const meter = tankMeterOr422(Number(req.params.id), res);
  if (!meter) return;
  const date = observationInput(req.body?.filled_at, meterZone(meter));
  const body = { ...req.body, filled_at: date.value };
  const error =
    date.error ?? validateRefill(body, meter.tank_size, readingWallNow(req.get('Time-Zone'))) ??
    (body.meter == null ? null : checkCounter(meter, body.filled_at, body.meter));
  if (error) return sendProblem(res, 422, error);
  const operation = body.operationId;
  if (operation !== undefined && (typeof operation !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(operation))) {
    return sendError(res, 422, 'request.invalid');
  }
  const actor = req.user?.id ?? 0;
  const fields = {
    meter_id: meter.id, filled_at: body.filled_at, meter: body.meter ?? null,
    liters: body.liters, total_eur: body.total_eur ?? null, currency: body.currency ?? null,
    level_after: body.level_after ?? null, note: (body.note ?? '').trim(),
  };
  const result = accessTransaction(() => {
    const prior = operation && stmt.refillOperation.get(actor, operation);
    if (prior) {
      const row = stmt.refillById.get(prior.refill_id);
      if (!Object.entries(fields).every(([key, value]) => row[key] === value)) return null;
      return { status: 200, row };
    }
    const { lastInsertRowid } = stmt.insertRefill.run(...Object.values(fields));
    if (operation) stmt.rememberRefill.run(actor, operation, lastInsertRowid);
    return { status: 201, row: stmt.refillById.get(lastInsertRowid) };
  });
  if (!result) return sendError(res, 409, 'refill.operationChanged');
  res.status(result.status).json(result.row);
});

app.delete('/api/refills/:id', requireObjectAccess('refill', 'manager'), removeById(stmt.removeRefill, 'delete_refill'));

app.use('/api', (_req, res) => sendError(res, 404, 'not_found'));

if (config.nodeEnv === 'production') {
  const assets = path.join(root, 'dist');
  // Route the frontend through one per-client budget before either handler reads from disk.
  app.use(rateLimit({
    windowMs: 60_000,
    limit: 600,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
  }));
  app.use(express.static(assets));
  app.get('/{*splat}', (_req, res) => res.sendFile('index.html', { root: assets }));
}

app.use((err, _req, res, _next) => {
  if (err.status >= 400 && err.status < 500) {
    return sendError(res, err.status, 'request.invalid');
  }
  console.error(JSON.stringify({ event: 'request.failed', at: Date.now(), status: 500 }));
  sendError(res, 500, 'server.error');
});
