import { locks } from '../locks.mjs'
// The caller owns one database session for the whole run. A session advisory
// lock also covers a second process that accidentally overlaps a restart.
const lock = locks.maintenance
const hour = 3600000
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
    ['website_checks', 'checked_at', history],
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
  }
  async function run() {
    const deadline = performance.now() + 95000
    const db = await s.pool.connect()
    let locked = false,
      reuse = true
    try {
      const {
        rows: [lease],
      } = await db.query(`select pg_try_advisory_lock(${lock}) as locked`)
      locked = lease.locked
      if (!locked) return false
      await db.query("set lock_timeout='3s'; set statement_timeout='8s'")
      const failures = []
      const step = async (name, action) => {
        if (signal.aborted) return
        try {
          await action()
        } catch {
          if (!signal.aborted) failures.push(name)
        }
      }
      const { rows } = await db.query(`select key,value from settings where key in
      ('record_preserve_time','ping_record_preserve_time','audit_log_preserve_time','offline_confirm_rounds',
       'offline_notify_never_reported','enable_ip_change_notification','notification_method')`)
      const settings = Object.fromEntries(rows.map((r) => [r.key, r.value]))
      await step('checks', async () => {
        state.checked = await direct.due(100, deadline - 20000)
      })
      await step('alerts', async () => {
        state.alerts = await alarms.run(db, settings, deadline)
      })
      if (Date.now() >= nextPrune)
        await step('retention', async () => {
          const batch = await prune(db, settings)
          state.pruned = batch.removed
          if (!batch.more) nextPrune = Date.now() + hour / 4
        })
      if (failures.length) {
        state.last_error = failures.join(',')
        throw Error('Maintenance incomplete')
      }
      return !signal.aborted
    } finally {
      if (locked) {
        try {
          await db.query(`reset lock_timeout;reset statement_timeout;select pg_advisory_unlock(${lock})`)
        } catch {
          reuse = false
        }
      }
      db.release(!reuse)
    }
  }
  function tick() {
    if (running) return running
    if (signal.aborted || s.snapshot || (!s.schedule && !(s.sandbox && io.testing)))
      return Promise.resolve(false)
    Object.assign(state, {
      last_started_at: new Date().toISOString(),
      last_error: null,
      checked: 0,
      alerts: 0,
      pruned: 0,
    })
    running = run()
      .catch((error) => {
        state.last_error ??= 'database'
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
