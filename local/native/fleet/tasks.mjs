import { createHash } from 'node:crypto'
import { probeTime } from '../measurement.mjs'
import { forbidden } from './protocol.mjs'

export async function readTasks(pool) {
  const { rows } = await pool.query(
    `select id,name,target,type,interval_sec,clients,all_clients,sort_order from ping_tasks order by sort_order,id`,
  )
  return new Map(
    rows.map((row) => {
      const id = Number(row.id)
      return [
        id,
        {
          ...row,
          id,
          all_clients: !!row.all_clients,
          clients: Array.isArray(row.clients) ? row.clients : [],
        },
      ]
    }),
  )
}
export function assigned(task, uuid) {
  return task && (task.all_clients || task.clients.includes(uuid))
}
export function active(task) {
  return task.all_clients || task.clients.length > 0
}

export const reportGrace = (seconds) => Math.max(30, seconds * 3) * 1000
export const policyGrace = (cfg, active) =>
  active ? reportGrace(cfg.activeSec) : Math.max(180, cfg.idleSec + 60) * 1000

export async function policy(s, state, uuid, reportNow = false) {
  const probes = (await s.checks?.tasks?.(uuid)) ?? []
  const row = state.roster.get(uuid)
  if (!row) throw forbidden()
  const { activeSec, idleSec, pingSec, viewerSec } = state.cfg
  const count = state.viewers?.activeCount() ?? 0
  const interval = count ? activeSec : idleSec
  const ping_tasks = []
  for (const task of state.tasks.values())
    if (assigned(task, uuid)) {
      const { id, name, type, target, all_clients } = task
      // Clients only need their own assignment, never the roster of other probes.
      ping_tasks.push({
        id,
        name,
        type,
        target,
        all_clients,
        clients: all_clients ? [] : [uuid],
        interval_sec: pingSec,
      })
    }
  const ping_policy_version = createHash('sha256')
    .update(JSON.stringify([pingSec, ping_tasks]))
    .digest('hex')
  return {
    type: 'policy',
    mode: count ? 'active' : 'idle',
    sample_interval_sec: interval,
    report_interval_sec: interval,
    report_now: Boolean(count && reportNow),
    viewer_count: count,
    viewer_ttl_sec: viewerSec,
    ping_interval_sec: pingSec,
    ping_policy_version,
    ping_tasks,
    website_probe_tasks: probes,
    policy_ttl_sec: count ? 30 : 120,
    idle_policy_ttl_sec: 120,
    traffic_reset_day: Number(row.traffic_reset_day),
    timestamp: Date.now(),
  }
}

// Loss is a measurement. Preserve repeated losses and quiet links as well as changes;
// distinct from a replay arriving in the same measurement interval. Apply the
// same jitter tolerance to host metrics and latency samples.
export function thresholdMs(seconds) {
  return seconds * 1000 - Math.min(5000, seconds * 50)
}
export function dueLatency(node, reports, tasks, interval, received) {
  if (!reports.some((r) => r.pings.length)) return { batches: [], clocks: node.clocks }
  const clocks = { ...node.clocks }
  const minAge = thresholdMs(interval)
  const measured = new Map()
  for (const { sample, pings } of reports) {
    const sampleTime = Date.parse(sample.time)
    for (const item of pings) {
      const id = item?.task_id,
        value = item?.value
      if (!Number.isSafeInteger(id) || !assigned(tasks.get(id), node.uuid) || !Number.isFinite(value))
        continue
      if (value !== -1 && (value < 0 || value > 60_000)) continue
      const at = probeTime(item, sampleTime, received, 31 * 86400_000)
      if (at === null) continue
      if (!measured.has(at)) measured.set(at, {})
      measured.get(at)[id] ??= Math.round(value)
    }
  }
  const batches = []
  for (const [at, values] of [...measured].sort(([a], [b]) => a - b)) {
    for (const id of Object.keys(values)) {
      if (at - (clocks[id] ?? 0) < minAge) delete values[id]
      else clocks[id] = at
    }
    if (Object.keys(values).length) batches.push({ time: new Date(at).toISOString(), values_json: values })
  }
  return { batches, clocks }
}
export async function saveLatency(db, uuid, batches) {
  if (!batches.length) return
  await db.query(
    `insert into ping_snapshots(client,time,values_json,batch_hash)
    select $1,time,values_json,encode(sha256(convert_to(values_json::text,'UTF8')),'hex')
    from jsonb_to_recordset($2::jsonb) x(time timestamptz,values_json jsonb)
    on conflict(client,time,batch_hash) where batch_hash is not null do nothing`,
    [uuid, JSON.stringify(batches)],
  )
}
