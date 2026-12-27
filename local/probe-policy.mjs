// Local policy is pinned to the approved site IDs AND targets. The 18 business tables remain portable.
import { readFile, lstat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'

export async function readWebsitePolicy(file) {
  if (!file) return []
  if (!isAbsolute(file)) throw Error('Policy must be an absolute credential path')
  const info = await lstat(file)
  if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > 4096) throw Error('Invalid policy file')
  const entries = JSON.parse(await readFile(file, 'utf8'))
  if (
    !Array.isArray(entries) ||
    entries.length === 0 || entries.length > 40 ||
    new Set(entries.map((x) => x.id)).size !== entries.length ||
    !entries.every((x) => Number.isSafeInteger(x.id) && x.id > 0 && /^[a-f0-9]{64}$/.test(x.sha256))
  )
    throw Error('Invalid probe scope')
  return entries
}
const relevant = new Set([
  'cfm_public_websites',
  'cfm_public_website_monitor',
  'cfm_website_monitors',
  'cfm_website_monitor',
  'cfm_update_website_monitor',
  'cfm_website_checks',
])
const match = `m.enabled and m.agent_probe_status_enabled and m.agent_probe_mode <> 'off'
 and encode(sha256(convert_to(m.url,'UTF8')),'hex') = policy.sha256`
// Respect the existing success window across several remote probes. Time comes from the local database.
const inspected = `with matched as (
 select m.id,m.config_revision,m.interval_sec,m.grace_period_sec,now() as as_of,
   greatest(m.interval_sec+30,m.grace_period_sec,180)*interval '1 second' as freshness
 from public.website_monitors m join jsonb_to_recordset($1::jsonb) as policy(id bigint,sha256 text) using(id)
 where ${match} and m.id=any($2::bigint[])
), observations as (
 select m.id,m.as_of,m.freshness,
   a.checked_at,a.ok,a.status_code,a.raw_status_code,a.latency_ms,
   f.checked_at as fallback_at,f.ok as fallback_ok,f.latency_ms as fallback_ms
 from matched m
 left join lateral (
   select w.checked_at,w.ok,w.status_code,w.raw_status_code,w.latency_ms from public.website_checks w
   where w.monitor_id=m.id and w.config_revision=m.config_revision and w.source_type='agent' and w.checked_at<=m.as_of+interval '5 seconds'
   order by (w.ok and w.checked_at>m.as_of-m.freshness) desc,w.checked_at desc,w.id desc limit 1
 ) a on true
 left join lateral (
   select w.checked_at,w.ok,w.latency_ms from public.website_checks w
   where w.monitor_id=m.id and w.config_revision=m.config_revision and w.source_type='worker' and w.checked_at<=m.as_of+interval '5 seconds'
   order by w.checked_at desc,w.id desc limit 1
 ) f on true
)
select id::int,checked_at as last_checked_at,
 checked_at+freshness as probe_expires_at,
 coalesce(checked_at>as_of-freshness,false) as fresh,ok,status_code,raw_status_code,latency_ms,
 case when fallback_at is null then null else jsonb_build_object(
  'checked_at',fallback_at,'ok',fallback_ok,'latency_ms',fallback_ms) end as fallback_check
from observations`

async function observe(db, scope, ids) {
  const { rows } = await db.query(inspected, [scope, ids])
  return new Map(
    rows.map((row) => [
      row.id,
      {
        probe_priority: true,
        probe_expires_at: row.probe_expires_at?.toISOString() ?? null,
        fallback_check: row.fallback_check,
        status: row.fresh ? (row.ok ? 'up' : 'down') : 'pending',
        last_effective_reason: !row.fresh ? 'probe_expired' : row.ok ? 'probe_success' : 'probe_failed',
        last_checked_at: row.last_checked_at?.toISOString() ?? null,
        last_status_code: row.fresh ? row.status_code : null,
        last_raw_status_code: row.fresh ? row.raw_status_code : null,
        last_latency_ms: row.fresh ? row.latency_ms : null,
      },
    ]),
  )
}
async function remoteHistory(db, ids, limit, hours) {
  if (!ids.length) return new Map()
  if (hours === null) {
    // A detail request needs only the latest rows. Keep ordering deterministic on tied timestamps.
    const { rows } = await db.query(
      `select m.id::int as id,coalesce(jsonb_agg(to_jsonb(c)-'id' order by c.checked_at desc,c.id desc)
       filter (where c.id is not null),'[]'::jsonb) as checks
      from public.website_monitors m left join lateral (
        select w.id,w.checked_at,w.ok,w.effective_status,w.effective_reason,w.status_code,w.raw_status_code,w.latency_ms,w.source_type
        from public.website_checks w where w.monitor_id=m.id and w.config_revision=m.config_revision and w.source_type='agent' and w.checked_at<=now()+interval '5 seconds'
        order by w.checked_at desc,w.id desc limit $2::integer
      ) c on true where m.id=any($1::integer[]) group by m.id`,
      [ids, limit],
    )
    return new Map(rows.map((row) => [row.id, row.checks]))
  }
  // Bucket the probe rows before selecting representatives, so a local failure cannot displace a probe.
  const { rows } = await db.query(
    `select monitor_id::int as id,
   jsonb_agg(to_jsonb(r)-'monitor_id'-'position' order by checked_at desc) as checks
 from (
   select *, row_number() over(partition by monitor_id order by checked_at desc) as position
   from (
    select distinct on(w.monitor_id, bucket) w.monitor_id,w.checked_at,w.ok,w.effective_status,
      w.effective_reason,w.status_code,w.raw_status_code,w.latency_ms,w.source_type,
      case when $3::int is null then w.id
       else floor(extract(epoch from (now()-w.checked_at))/greatest(60,floor($3::numeric*3600/$2::int)))::bigint end as bucket
    from public.website_checks w join public.website_monitors active on active.id=w.monitor_id and active.config_revision=w.config_revision where w.monitor_id=any($1::bigint[]) and w.source_type='agent'
     and w.checked_at<=now()+interval '5 seconds'
     and w.checked_at>=now()-$3::int*interval '1 hour'
    order by w.monitor_id,bucket,w.checked_at desc,w.id desc
   ) ranked
 ) r where position<=$2::int group by monitor_id`,
    [ids, limit, hours],
  )
  return new Map(rows.map((row) => [row.id, row.checks.map(({ bucket, ...sample }) => sample)]))
}
const clamp = (value, fallback, max) => Math.max(1, Math.min(max, Number.isInteger(value) ? value : fallback))

async function record(db, check, scope, original) {
  const id = Number(check.monitor_id)
  await db.query('begin')
  try {
    const locked = await db.query(
      `select m.id,m.config_revision from public.website_monitors m
    join jsonb_to_recordset($1::jsonb) as policy(id bigint,sha256 text) using(id)
    where m.id=$2 and ${match} for update of m`,
      [scope, id],
    )
    if (!locked.rowCount) {
      const result = await original(db)
      await db.query('commit')
      return result
    }
    if(!check.config_revision || locked.rows[0].config_revision !== check.config_revision){
      await db.query('rollback'); return null
    }
    const source = check.source_type ?? 'worker'
    if (!['agent', 'worker'].includes(source) || typeof check.ok !== 'boolean') throw Error('Invalid check')
    // The main and fallback histories have independent clocks. A late fallback must never
    // suppress a valid remote result, and no task may update another configuration generation.
    const inserted = await db.query(
      `insert into public.website_checks (
   monitor_id,checked_at,ok,effective_status,effective_reason,status_code,raw_status_code,latency_ms,error,source_type,source_client,config_revision)
   select $1,coalesce($2::timestamptz,now()),$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::uuid
   where not exists (select 1 from public.website_checks older
     where older.monitor_id=$1 and older.config_revision=$12::uuid and older.source_type=$10
      and older.source_client is not distinct from $11 and older.checked_at>=coalesce($2::timestamptz,now()))`,
      [
        id,
        check.checked_at,
        check.ok,
        check.ok ? 'up' : 'down',
        check.effective_reason,
        check.status_code,
        check.raw_status_code,
        check.latency_ms,
        check.error,
        source,
        source === 'agent' ? check.source_client : null,
        check.config_revision,
      ],
    )
    if(!inserted.rowCount){await db.query('rollback');return null}
    const state = (await observe(db, scope, [id])).get(id)
    if (!state) throw Error('Priority scope changed')
    // Local errors have a separate timeline. They never create or clear a primary outage.
    const {
      rows: [row],
    } = await db.query(
      `update public.website_monitors set status=$2,
    last_checked_at=$3,last_status_code=$4,last_raw_status_code=$5,last_latency_ms=$6,
    last_effective_reason=$7,last_error=case when $2='down' then 'probe_failed' else null end,
    last_success_at=case when $2='up' then $3 else last_success_at end,
    last_failure_at=case when $2='down' then $3 else last_failure_at end,
    last_notified_at=case when $2='down' and status<>'down' then null else last_notified_at end,
    down_since=case when $2='down' then coalesce(down_since,$3::timestamptz) else null end,
    updated_at=now() where id=$1 returning to_jsonb(website_monitors) as value`,
      [
        id,
        state.status,
        state.last_checked_at,
        state.last_status_code,
        state.last_raw_status_code,
        state.last_latency_ms,
        state.last_effective_reason,
      ],
    )
    await db.query('commit')
    // As in the original RPC, suppress immediate fallbacks when another probe recently succeeded.
    if (source === 'agent' && !check.ok && state.status === 'up') return null
    return { ...row.value, ...state }
  } catch (e) {
    await db.query('rollback')
    throw e
  }
}

export function websiteRpc(pool, entries, call) {
  if (!entries.length) return (name, args) => call(pool, name, args)
  const scope = JSON.stringify(entries)
  const policyIds = new Set(entries.map((e) => e.id))
  return async (name, body) => {
    if (name === 'cfm_record_website_check' && policyIds.has(Number(body?.input_check?.monitor_id))) {
      const db = await pool.connect()
      try {
        return await record(db, body.input_check, scope, (client) => call(client, name, body))
      } finally {
        db.release()
      }
    }
    if (!relevant.has(name)) return call(pool, name, body)
    const result = await call(pool, name, body)
    if (!result) return result
    const onlyChecks = name === 'cfm_website_checks'
    const list = name === 'cfm_public_websites'
    const history = list || onlyChecks || name === 'cfm_public_website_monitor'
    const rows = onlyChecks
      ? [{ id: Number(body.input_monitor_id) }]
      : Array.isArray(result)
        ? result
        : [result]
    const ids = rows.map((x) => Number(x.id)).filter((id) => policyIds.has(id))
    if (!ids.length) return result
    const states = await observe(pool, scope, ids)
    if (!states.size) return result
    const checks = history
      ? await remoteHistory(
          pool,
          [...states.keys()],
          clamp(body.check_limit ?? body.input_check_limit ?? body.input_limit, 120, list ? 120 : 500),
          list ? clamp(body.period_hours, 24, 72) : null,
        )
      : null
    if (onlyChecks) return checks.get(ids[0]) ?? []
    const enriched = rows.map((row) => {
      const id = Number(row.id)
      return states.has(id)
        ? { ...row, ...states.get(id), ...(checks ? { checks: checks.get(id) ?? [] } : {}) }
        : row
    })
    return Array.isArray(result) ? enriched : enriched[0]
  }
}

