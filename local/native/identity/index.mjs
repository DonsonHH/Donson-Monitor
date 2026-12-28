import { settings } from './settings.mjs'
import metadata from '../../package.json' with { type: 'json' }
import { accounts } from './account.mjs'
import { record, auditPage } from './audit.mjs'
import { attempts } from './attempts.mjs'
import { authentication } from './authentication.mjs'
import { sessions } from './sessions.mjs'

// Use actual relations, including indexes and TOAST, without scanning sample rows.
async function system(s) {
  const {
    rows: [storage],
  } = await s.pool.query(`select current_setting('server_version') as version,
    pg_database_size(current_database()) as bytes, sum(pg_total_relation_size(c.oid)) as history
    from pg_class c join pg_namespace n on n.oid=c.relnamespace
    where n.nspname='public' and c.relname in ('records','gpu_records','gpu_snapshots','ping_records',
      'ping_snapshots','website_checks','audit_logs')`)
  const { rss, heapUsed } = process.memoryUsage(),
    { user, system } = process.cpuUsage()
  return {
    version: metadata.version,
    uptime: Math.floor(process.uptime()),
    memory: { rss, heap: heapUsed },
    cpuSeconds: (user + system) / 1e6,
    node: process.versions.node,
    database: {
      version: storage.version,
      bytes: Number(storage.bytes),
      historyBytes: Number(storage.history),
    },
    schedule: !!s.schedule,
    checks: s.checks?.status?.() ?? null,
    fleet: s.fleet?.status?.() ?? null,
  }
}

export function createIdentity(s) {
  const devices = sessions(s)
  const attempt = attempts(s)
  const audit = (ctx, action, detail, db = s.pool) => record(db, ctx, action, detail)
  const publicSettings = settings(s, devices)
  const clear = authentication(s, devices, attempt, accounts(s, devices, attempt))
  s.api.route('GET', '/api/session', 'auth', devices.status)
  s.api.route('POST', '/api/logout', 'auth', devices.logout)
  s.api.route('GET', '/api/admin/audit', 'session', (ctx) => auditPage(s.pool, ctx))
  s.api.route('GET', '/api/admin/system', 'session', () => system(s))
  return {
    audit,
    publicSettings,
    authorize: devices.authorize,
    revalidate: devices.revalidate,
    close() {
      clear()
      devices.close()
    },
  }
}
