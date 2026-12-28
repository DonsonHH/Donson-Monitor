import { transaction } from '../transaction.mjs'
import { problem } from '../http.mjs'
import { checkTarget } from './outbound.mjs'
import { commitCheck } from './observations.mjs'

// Manual runs, scheduled checks and confirmations all share the same budget.
// Hold no database transaction during network I/O.
export function directChecks(s, priority, io, signal) {
  const pending = new Map()
  const allow = !s.snapshot && (!s.sandbox || Boolean(io.request && io.lookup))
  async function check(row) {
    const started = new Date()
    const result = await checkTarget(row, { ...io, signal })
    signal.throwIfAborted()
    return transaction(s.pool, (db) => commitCheck(db, priority, row, result, started))
  }
  async function run(row) {
    if (!allow) throw problem(409, 'isolated', '预览环境不访问外部网站')
    signal.throwIfAborted()
    const key = row.config_revision
    if (pending.has(key)) return pending.get(key)
    if (pending.size >= 4) throw problem(429, 'busy', '检查任务较多，请稍后再试')
    const result = check(row).finally(() => pending.delete(key))
    pending.set(key, result)
    return result
  }
  async function due(limit, deadline, id = null) {
    if (!allow) return 0
    const { rows } = await s.pool.query(
      `select m.* from website_monitors m
     left join lateral (select coalesce(max(checked_at),
       case when (m.agent_probe_mode='off' or not m.agent_probe_status_enabled)
         and m.last_checked_at<=now()+interval '5 seconds' then m.last_checked_at end) as last_at from website_checks
       where monitor_id=m.id and config_revision=m.config_revision and source_type='worker'
         and checked_at<=now()+interval '5 seconds') d on true
     where m.enabled and ($1::bigint is null or m.id=$1)
       and (d.last_at is null or d.last_at<=now()-m.interval_sec*interval '1 second')
       and (m.agent_probe_mode='off' or not m.agent_probe_status_enabled or not exists(
         select 1 from website_checks w where w.monitor_id=m.id and w.config_revision=m.config_revision
          and w.source_type='agent' and w.ok and w.checked_at<=now()+interval '5 seconds'
          and w.checked_at>now()-greatest(m.interval_sec+30,m.grace_period_sec,180)*interval '1 second'))
     order by d.last_at nulls first,m.sort_order,m.id limit $2`,
      [id, limit],
    )
    let index = 0,
      checked = 0
    const lane = async () => {
      while (index < rows.length && !signal.aborted && pending.size < 4) {
        const row = rows[index++]
        if (performance.now() + row.timeout_sec * 1000 > deadline) continue
        if (await run(row)) checked++
      }
    }
    const jobs = await Promise.allSettled(Array.from({ length: Math.min(4, rows.length) }, lane))
    const failure = jobs.find((item) => item.status === 'rejected')
    if (failure) throw failure.reason
    return checked
  }
  // Do not delay an agent ACK on a slow independent confirmation. The next
  // scheduled turn retries work that could not start within the shared budget.
  const confirmations = new Map()
  function confirm(id) {
    if (
      !allow ||
      signal.aborted ||
      confirmations.has(id) ||
      confirmations.size >= 4 ||
      !s.limit('website:confirm:' + id, 2, 60000)
    )
      return
    const task = due(1, performance.now() + 32000, id)
      .catch(() => {
        if (!signal.aborted) console.error('Website confirmation unavailable')
      })
      .finally(() => confirmations.delete(id))
    confirmations.set(id, task)
  }
  return {
    run,
    due,
    confirm,
    drain: () => Promise.allSettled([...pending.values(), ...confirmations.values()]),
  }
}
