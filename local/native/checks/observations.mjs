import { transaction } from '../transaction.mjs'
import { probeTime } from '../measurement.mjs'
import { classifyStatus } from './outbound.mjs'
import { assigned } from './assignments.mjs'
import { numberIn } from './validation.mjs'
import { reason, health, observationFields, recentObservations } from './websites.mjs'

export async function tasks(pool, uuid) {
  return (await assigned(pool, uuid)).map(({ wire_id, id, ...task }) => ({ ...task, id: wire_id }))
}
function validated(row, item) {
  if (
    !item ||
    typeof item.ok !== 'boolean' ||
    !['up', 'down'].includes(item.effective_status) ||
    item.ok !== (item.effective_status === 'up') ||
    !numberIn(item.latency_ms, 0, 60000) ||
    (item.config_revision !== undefined && item.config_revision !== row.config_revision)
  )
    return null
  const code = item.status_code ?? null
  if (
    (code !== null && !numberIn(code, 100, 599)) ||
    (item.raw_status_code != null && !numberIn(item.raw_status_code, 100, 599))
  )
    return null
  if ((row.method === 'TCP' && code !== null) || (row.method !== 'TCP' && item.ok && code === null))
    return null
  const result =
    code !== null || item.ok
      ? classifyStatus(row, code)
      : { ok: false, effective_reason: reason(item.effective_reason, false) }
  if (result.ok !== item.ok) return null
  return { ...result, status_code: code, latency_ms: item.latency_ms }
}

export async function commitCheck(db, priority, site, result, started, client = null) {
  const {
    rows: [locked],
  } = await db.query(
    `select id from website_monitors
   where id=$1 and enabled and config_revision=$2::uuid for update`,
    [site.id, site.config_revision],
  )
  if (!locked) return false
  if (client) {
    // Re-evaluate visibility and assignments after obtaining the generation lock.
    const current = await assigned(db, client)
    if (!current.some((row) => row.wire_id === site.wire_id && row.config_revision === site.config_revision))
      return false
  }
  // A real task runs at most once per minute. Allow short recovery bursts,
  // while bounding writes per task in measurement time across all transports.
  const inserted = await db.query(
    `insert into website_checks(monitor_id,config_revision,checked_at,source_type,source_client,ok,
    effective_status,effective_reason,status_code,raw_status_code,latency_ms,error)
  select $1,$2,$3,$4,$5,$6,case when $6 then 'up' else 'down' end,$7,$8,$8,$9,case when $6 then null else $7 end
  where not exists(select 1 from website_checks where monitor_id=$1 and config_revision=$2
    and source_type=$4 and source_client is not distinct from $5::text and checked_at >= $3)
    and ($5::text is null or not exists(select 1 from website_checks
      where monitor_id=$1 and config_revision=$2 and source_type='agent' and source_client=$5::text
        and checked_at>$3::timestamptz-interval '60 seconds' offset 3 limit 1))`,
    [
      site.id,
      site.config_revision,
      started,
      client ? 'agent' : 'worker',
      client,
      result.ok,
      result.effective_reason,
      result.status_code,
      result.latency_ms,
    ],
  )
  if (!inserted.rowCount) return false
  const {
    rows: [row],
  } = await db.query(
    `select m.*,${observationFields} from website_monitors m
   cross join (select now() as as_of) instant ${recentObservations} where m.id=$1`,
    [site.id],
  )
  const current = health(row, priority)
  await db.query(
    `update website_monitors set status=$2, last_checked_at=$3,last_status_code=$4,last_raw_status_code=$4,
   last_latency_ms=$5,last_effective_reason=$6,last_error=case when $2='down' then $6 else null end,
   last_success_at=case when $2='up' then $3 else last_success_at end,
   last_failure_at=case when $2='down' then $3 else last_failure_at end,
   down_since=$7,last_notified_at=case when $2='down' and status<>'down' then null else last_notified_at end,
   updated_at=now() where id=$1`,
    [
      site.id,
      current.status,
      current.last_checked_at,
      current.last_status_code,
      current.last_latency_ms,
      current.last_effective_reason,
      current.down_since,
    ],
  )
  return true
}
export async function report(s, priority, uuid, items, measuredAt, confirm) {
  if (s.snapshot || !Array.isArray(items) || !items.length) return 0
  const received = Date.now()
  const sampleTime = new Date(measuredAt ?? received).getTime()
  const incoming = new Map()
  for (const item of items.slice(0, 50)) {
    if (!numberIn(item?.monitor_id, 1000000000, 2147483647) || incoming.has(item.monitor_id)) continue
    const at = probeTime(item, sampleTime, received, 600000)
    if (at !== null) incoming.set(item.monitor_id, { item, started: new Date(at) })
  }
  if (!incoming.size || !s.limit('website:reports:' + uuid, 120, 60000)) return 0
  const sites = await assigned(s.pool, uuid)
  let accepted = 0
  for (const row of sites) {
    const check = incoming.get(row.wire_id)
    if (!check) continue
    const result = validated(row, check.item)
    if (
      result &&
      (await transaction(s.pool, (db) => commitCheck(db, priority, row, result, check.started, uuid)))
    ) {
      accepted++
      if (!result.ok && s.schedule && !s.sandbox) confirm(row.id)
    }
  }
  return accepted
}
