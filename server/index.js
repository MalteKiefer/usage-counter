import { app, b2 } from './app.js';
import { initAuth, reportSigningStatus } from './auth.js';
import { config } from './config.js';
import { pruneAccessAudit } from './access.js';
import { accessSummary } from './access-summary.js';

const { port, host } = config;

console.log(JSON.stringify(accessSummary(config)));
await initAuth();
if (config.saml.enabled) setInterval(reportSigningStatus, 60 * 60_000).unref();
if (config.auditRetentionDays) {
  pruneAccessAudit();
  setInterval(() => {
    if (app.locals.activeWaterMigration) return;
    try {
      pruneAccessAudit();
    } catch {
      console.warn(JSON.stringify({ event: 'access.retention_failed' }));
    }
  }, 24 * 60 * 60_000).unref();
}
if (b2) {
  function scheduleBackup() {
    b2.tick().catch(() => console.warn(JSON.stringify({ event: 'backup.schedule_failed' })));
  }
  scheduleBackup();
  setInterval(scheduleBackup, 60_000).unref();
}
app.listen(port, host, () => console.log(`API listening on http://${host}:${port}`));
