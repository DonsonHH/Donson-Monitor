import { locks } from '../locks.mjs'
import { MaintenanceDeferred, scanSeconds } from './schedule.mjs'
// The caller owns one database session for the whole run. A session advisory
// lock also covers a second process that accidentally overlaps a restart.
const lock = locks.maintenance
const hour = 3600000
class Incomplete extends Error {}
function retention(settings, key, min, max, fallback) {
  const value = Number(settings[key])
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback
}
async function prune(db, settings) {
  const history = retention(settings, 'record_preserve_time', 1, 72, 72)
  const ping = retention(settings, 'ping_record_preserve_time', 1, 72, history)
  const audit = retention(settings, 'audit_log_preserve_time', 24, 87600, 2160)
  const targets = [
    ['records', 'time', history],
    ['gpu_records', 'time', history],
    ['gpu_snapshots', 'time', history],
    ['ping_records', 'time', ping],
    ['ping_snapshots', 'time', ping],
    ['audit_logs', 'time', audit],
  ]
  let removed = 0,
    more = false
  for (const [table, stamp, hours] of targets) {
    const { rowCount } = await db.query(
      `delete from ${table} where id in
      (select id from ${table} where ${stamp}<now()-$1*interval '1 hour' order by ${stamp},id limit 1000)`,
      [hours],
    )
    removed += rowCount
    if (rowCount === 1000) more = true
  }
  const logins = await db.query(`delete from login_rate_limits where bucket in (
   select bucket from login_rate_limits where last_failed_at<now()-interval '1 day' and coalesce(locked_until,now())<=now()
   order by last_failed_at limit 1000 for update skip locked)`)
  const obsolete = await db.query(`delete from cfm_internal.notification_delivery_state where key in (
   select key from cfm_internal.notification_delivery_state
   where (retired_at is not null or cfm_internal.notification_delivery_entity_exists(key,false) is false
      or (key like 'ip:%' and updated_at<now()-interval '2 days'))
   and not (status='pending' and claim_token is not null and next_attempt_at>now())
   order by key limit 1000 for update skip locked)`)
  return {
    removed: removed + logins.rowCount + obsolete.rowCount,
    more: more || logins.rowCount === 1000 || obsolete.rowCount === 1000,
  }
}
async function pruneWebsiteChecks(db, settings) {
  const history = retention(settings, 'record_preserve_time', 1, 72, 72)
  // A remote result can outlive a short history window. Keep only the
  // newest remote check, latest success and direct fallback while still
  // authoritative for the active configuration. Never retain a retired target.
  const checks = await db.query(
    `with required as materialized (
      select x.id from website_monitors m cross join lateral (
        (select id from website_checks where monitor_id=m.id and config_revision=m.config_revision
          and source_type='agent' and checked_at<=now()+interval '5 seconds'
          and checked_at>now()-greatest(m.interval_sec+30,m.grace_period_sec,180)*interval '1 second'
          order by checked_at desc,id desc limit 1)
        union all
        (select id from website_checks where monitor_id=m.id and config_revision=m.config_revision
          and source_type='agent' and ok and checked_at<=now()+interval '5 seconds'
          and checked_at>now()-greatest(m.interval_sec+30,m.grace_period_sec,180)*interval '1 second'
          order by checked_at desc,id desc limit 1)
        union all
        (select id from website_checks where monitor_id=m.id and config_revision=m.config_revision
          and source_type='worker' and checked_at<=now()+interval '5 seconds'
          and checked_at>now()-greatest(m.interval_sec+30,m.interval_sec+m.timeout_sec+$2::int+5,
              m.grace_period_sec,180)*interval '1 second'
          order by checked_at desc,id desc limit 1)
      ) x where m.enabled and m.agent_probe_mode<>'off' and m.agent_probe_status_enabled
        and greatest(m.interval_sec+30,m.interval_sec+m.timeout_sec+$2::int+5,m.grace_period_sec,180)>$1*3600
    ) delete from website_checks where id in (
      select id from website_checks where checked_at<now()-$1*interval '1 hour'
      and id not in (select id from required) order by checked_at,id limit 1000)`,
    [history, scanSeconds],
  )
  return checks.rowCount
}
export function maintenance(s, io, signal, direct, alarms) {
  let running = null,
    nextPrune = 0
  const state = {
    last_started_at: null,
    last_finished_at: null,
    last_error: null,
    checked: 0,
    alerts: 0,
    pruned: 0,
    last_pruned_at: null,
  }
  async function run(checksOnly) {
    const deadline = performance.now() + 95000
    let db,
      locked = false,
      reuse = false,
      alertsStarted = false
    try {
      db = await s.pool.connect()
      const {
        rows: [lease],
      } = await db.query(`select pg_try_advisory_lock(${lock}) as locked`)
      locked = lease.locked
      reuse = true
      if (!locked) return false
      await db.query("set lock_timeout='3s'; set statement_timeout='8s'")
      const failures = checksOnly
        ? (state.last_error?.split(',').filter((key) => key === 'alerts' || key === 'retention') ?? [])
        : []
      const step = async (name, action) => {
        if (signal.aborted) return
        try {
          await action()
        } catch {
          if (!signal.aborted) failures.push(name)
        }
      }
      await step('checks', async () => {
        state.checked = await direct.due(100, deadline - 20000)
      })
      if (!checksOnly) {
        const { rows } = await db.query(`select key,value from settings where key in
        ('record_preserve_time','ping_record_preserve_time','audit_log_preserve_time','offline_confirm_rounds',
         'offline_notify_never_reported','enable_ip_change_notification','notification_method')`)
        const settings = Object.fromEntries(rows.map((r) => [r.key, r.value]))
        await step('alerts', async () => {
          alertsStarted = true
          state.alerts = await alarms.run(db, settings, deadline)
        })
        if (Date.now() >= nextPrune)
          await step('retention', async () => {
            const batch = await prune(db, settings)
            state.pruned = batch.removed
            state.last_pruned_at = new Date().toISOString()
            const checked = await pruneWebsiteChecks(db, settings)
            state.pruned += checked
            if (!batch.more && checked < 1000) nextPrune = Date.now() + hour / 4
          })
      }
      state.last_error = failures.join(',') || null
      if (failures.some((key) => !checksOnly || key === 'checks'))
        throw new Incomplete('Maintenance incomplete')
      return !signal.aborted
    } catch (error) {
      if (!alertsStarted && !(error instanceof Incomplete))
        throw new MaintenanceDeferred('Alerts did not start', { cause: error })
      throw error
    } finally {
      if (locked) {
        try {
          await db.query(`reset lock_timeout;reset statement_timeout;select pg_advisory_unlock(${lock})`)
        } catch {
          reuse = false
        }
      }
      db?.release(!reuse)
    }
  }
  function tick({ checksOnly = false } = {}) {
    if (running) return running
    if (signal.aborted || s.snapshot || (!s.schedule && !(s.sandbox && io.testing)))
      return Promise.resolve(false)
    Object.assign(state, {
      last_started_at: new Date().toISOString(),
      checked: 0,
    })
    running = run(checksOnly)
      .catch((error) => {
        if (!(error instanceof Incomplete)) state.last_error = 'database'
        throw error
      })
      .finally(() => {
        state.last_finished_at = new Date().toISOString()
        running = null
      })
    return running
  }
  return {
    tick,
    status: () => ({ ...state, running: Boolean(running) }),
    drain: () => Promise.allSettled(running ? [running] : []),
  }
}
