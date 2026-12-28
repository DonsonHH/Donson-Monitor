import { locks } from '../locks.mjs'
import { transaction } from '../transaction.mjs'
import { createHash } from 'node:crypto'
import { problem } from '../http.mjs'
import { targetUrl } from './outbound.mjs'
import { coverage } from './assignments.mjs'
import { scanSeconds } from './schedule.mjs'
import { requireValue, allowed, validName, parseId, numberIn, confirmedClients } from './validation.mjs'

const editorDefaults = {
  name: '',
  url: '',
  method: 'GET',
  expected_status_min: 200,
  expected_status_max: 399,
  interval_sec: 120,
  timeout_sec: 10,
  grace_period_sec: 180,
  enabled: true,
  hidden: false,
  hide_url: false,
  agent_probe_mode: 'off',
  agent_probe_clients: [],
  agent_probe_limit: 3,
  agent_probe_status_enabled: true,
}
const editorKeys = Object.keys(editorDefaults)
const editorValues = (row) =>
  editorKeys.map((k) => (k === 'agent_probe_clients' ? JSON.stringify(row[k]) : row[k]))
const notFound = () => problem(404, 'website_missing', '找不到这个网站')
const stale = () => problem(409, 'website_changed', '网站配置已变更，请刷新后重试')
const shape = Object.freeze({
  expected_status_min: [100, 599],
  expected_status_max: [100, 599],
  interval_sec: [60, 86400],
  timeout_sec: [1, 30],
  grace_period_sec: [30, 86400],
  agent_probe_limit: [1, 10],
})
async function configuration(db, body, old) {
  allowed(body, old ? [...editorKeys, 'config_revision'] : editorKeys)
  if (old && body.config_revision !== undefined && body.config_revision !== old.config_revision) throw stale()
  const row = { ...editorDefaults, ...old, ...body }
  // Pausing alone must remain possible if a legacy host is now forbidden or
  // the only selected probe has been removed. Resuming revalidates everything.
  if (
    old &&
    body.enabled === false &&
    Object.keys(body).every((key) => ['enabled', 'config_revision'].includes(key))
  )
    return row
  row.name = validName(row.name)
  requireValue(['GET', 'HEAD', 'TCP'].includes(row.method), '请选择 GET、HEAD 或 TCP')
  try {
    const parsed = targetUrl(row.url, row.method)
    // A spelling change is a new probe target. Preserve original spelling for
    // untouched imported addresses, which are bound to a local digest.
    if (old?.url !== row.url) row.url = parsed.href
  } catch {
    throw problem(400, 'invalid_target', '请填写公开的 HTTP、HTTPS 或 TCP 地址，不能包含账号、密码或片段')
  }
  for (const [field, limits] of Object.entries(shape))
    requireValue(numberIn(row[field], ...limits), '检查间隔、超时、状态码或节点数量超出范围')
  requireValue(row.expected_status_min <= row.expected_status_max, '最低状态码不能大于最高状态码')
  for (const field of ['enabled', 'hidden', 'hide_url', 'agent_probe_status_enabled'])
    requireValue(typeof row[field] === 'boolean')
  requireValue(['off', 'selected', 'country_auto'].includes(row.agent_probe_mode))
  await confirmedClients(db, row.agent_probe_clients)
  if (row.agent_probe_mode === 'selected')
    requireValue(row.agent_probe_clients.length > 0, '请至少选择一个探针')
  return row
}

const successReasons = new Set([
  'status_in_expected_range',
  'reachable_challenge',
  'tcp_connect',
  'probe_success',
])
const failureReasons = new Set([
  'http_status_mismatch',
  'timeout',
  'connection',
  'network_error',
  'dns_error',
  'tls_error',
  'unsafe_host',
  'unsafe_redirect',
  'redirect_limit',
  'probe_failed',
])
export function reason(value, ok) {
  if ((ok ? successReasons : failureReasons).has(value)) return value
  return ok ? 'probe_success' : 'network_error'
}
function visibleCheck(row) {
  if (!row) return null
  return {
    checked_at: row.checked_at,
    ok: row.ok,
    status_code: row.status_code,
    latency_ms: row.latency_ms,
    effective_reason: reason(row.effective_reason, row.ok),
    source_type: row.source_type,
  }
}
export function pinnedPolicy(entries = []) {
  const scope = new Map(entries.map(({ id, sha256 }) => [id, sha256]))
  return (row) => {
    const hash = scope.get(Number(row.id))
    return Boolean(
      row.enabled &&
      row.agent_probe_status_enabled &&
      row.agent_probe_mode !== 'off' &&
      hash &&
      createHash('sha256').update(row.url).digest('hex') === hash,
    )
  }
}
// Use one clock and one snapshot for display and reconciliation. Each source
// has its own clock. A fallback must not make a stale probe current.
export const recentObservations = `
 left join lateral (
   select checked_at,ok,latency_ms,effective_reason,status_code,source_type from website_checks
   where monitor_id=m.id and config_revision=m.config_revision and source_type='worker' and checked_at<=instant.as_of+interval '5 seconds'
   order by checked_at desc,id desc limit 1
 ) direct on true
 left join lateral (
   select checked_at,ok,latency_ms,effective_reason,status_code,source_type from website_checks
   where monitor_id=m.id and config_revision=m.config_revision and source_type='agent'
     and m.agent_probe_mode<>'off' and checked_at<=instant.as_of+interval '5 seconds'
   order by checked_at desc,id desc limit 1
 ) remote on true
 left join lateral (
   select checked_at,ok,latency_ms,effective_reason,status_code,source_type from website_checks
   where monitor_id=m.id and config_revision=m.config_revision and source_type='agent' and ok
     and m.agent_probe_mode<>'off' and checked_at<=instant.as_of+interval '5 seconds'
     and checked_at>instant.as_of-greatest(m.interval_sec+30,m.grace_period_sec,180)*interval '1 second'
   order by checked_at desc,id desc limit 1
 ) success on true`
export const observationFields = `instant.as_of as as_of, to_jsonb(direct) as direct,
 to_jsonb(remote) as remote,to_jsonb(success) as success`
export function health(row, priority) {
  const span = 1000 * Math.max(row.interval_sec + 30, row.grace_period_sec, 180)
  const useProbe = row.agent_probe_mode !== 'off' && row.agent_probe_status_enabled
  const probe = useProbe && (row.success || row.remote)
  const prefer = priority(row)
  // Retention can be shorter than a direct check interval. The summary is
  // reset by the same configuration trigger that rotates the revision.
  const retained =
    !useProbe &&
    !row.direct &&
    row.last_checked_at &&
    ['up', 'down'].includes(row.status) &&
    Date.parse(row.last_checked_at) <= row.as_of.getTime() + 5000
      ? {
          checked_at: row.last_checked_at,
          ok: row.status === 'up',
          status_code: row.last_status_code,
          latency_ms: row.last_latency_ms,
          effective_reason: row.last_effective_reason,
          source_type: 'worker',
        }
      : null
  const current = prefer ? probe : (useProbe && row.success) || row.direct || retained
  const expiry = probe ? Date.parse(probe.checked_at) + span : null
  const freshness =
    current?.source_type === 'worker'
      ? Math.max(span, 1000 * (row.interval_sec + scanSeconds + (row.timeout_sec || 0) + 5))
      : span
  const fresh = current && Date.parse(current.checked_at) + freshness > row.as_of.getTime()
  const status = !row.enabled ? 'paused' : !fresh ? 'pending' : current.ok ? 'up' : 'down'
  const why = !row.enabled
    ? 'paused'
    : !fresh
      ? prefer
        ? 'probe_expired'
        : current
          ? 'stale'
          : 'pending'
      : reason(current.effective_reason, current.ok)
  return {
    status,
    probe_priority: prefer,
    probe_expires_at: expiry ? new Date(expiry).toISOString() : null,
    last_checked_at: current?.checked_at ?? null,
    last_status_code: fresh ? current.status_code : null,
    last_latency_ms: fresh ? current.latency_ms : null,
    last_effective_reason: why,
    down_since: status === 'down' ? (row.down_since ?? current.checked_at) : null,
    source_type: current?.source_type ?? null,
    fallback_check: prefer ? visibleCheck(row.direct) : null,
  }
}
function publicUrl(row) {
  if (row.hide_url || row.method === 'TCP') return null
  try {
    return targetUrl(row.url, row.method).origin
  } catch {
    return null
  }
}
function site(row, admin, priority, assignments) {
  const result = {
    id: Number(row.id),
    name: row.name,
    url: admin ? row.url : publicUrl(row),
    method: row.method,
    enabled: row.enabled,
    interval_sec: row.interval_sec,
    ...health(row, priority),
    samples: row.samples,
    successes: row.successes,
    checks: (row.checks ?? []).map(visibleCheck),
  }
  if (admin) {
    for (const key of editorKeys) result[key] = row[key]
    result.config_revision = row.config_revision
    result.sort_order = row.sort_order
    if (row.enabled && row.agent_probe_mode !== 'off')
      result.probe_assignment = assignments.get(row.id) ?? { assigned: 0, limited: 0 }
  }
  return result
}
function numberQuery(url, key, fallback, max) {
  if (!url.searchParams.has(key)) return fallback
  const value = Number(url.searchParams.get(key))
  requireValue(numberIn(value, 1, max), '时间范围或条数无效')
  return value
}
// A boundary names a visible check, including its tie-breaker, without exposing
// the global sequence or the private revision. Preserve PostgreSQL microseconds.
function boundary(url) {
  const token = url.searchParams.get('before')
  if (token === null) return null
  const parts = token.split('/')
  const instant = /^[12]\d{3}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)$/
  requireValue(
    parts.length === 3 &&
      /^[a-f0-9]{64}$/.test(parts[2]) &&
      parts
        .slice(0, 2)
        .every(
          (v) =>
            instant.test(v) &&
            Number.isFinite(Date.parse(v)) &&
            new Date(v).toISOString().slice(0, 19) === v.slice(0, 19),
        ),
    '检查记录页码无效',
  )
  return { asOf: parts[0], stamp: parts[1], hash: parts[2] }
}
function logPage(row, limit, scope) {
  const checks = row.checks ?? []
  const end = checks[limit - 1]
  const next =
    checks.length > limit
      ? [
          row.as_of.toISOString(),
          end.checked_at,
          createHash('sha256').update(`${row.config_revision}:${end.seq}:${scope}`).digest('hex'),
        ].join('/')
      : null
  return { checks: checks.slice(0, limit).map(visibleCheck), next }
}
// Exact totals, a small page for reading and a separately bounded chart. In a
// dense range prefer failures and slow requests, and retain both endpoints.
const trendQuery = `
  select jsonb_agg(jsonb_build_array(checked_at,latency_ms,ok) order by checked_at,id)
  from (
    select *,row_number() over(partition by bucket order by ok,latency_ms desc nulls last,id) as rank
    from (
      select checked_at,id,ok,latency_ms,ntile(718) over ordered as bucket,
        row_number() over ordered as pos,count(*) over() as total
      from history window ordered as (order by checked_at,id)
    ) numbered
  ) ranked
  where total<=720 or rank=1 or pos=1 or pos=total`
export function websiteRoutes(s, priority, runDirect) {
  const { pool, api } = s
  async function read(id, admin, url = new URL(s.origin), db = pool) {
    const hours = numberQuery(url, 'hours', 24, 168)
    const limit = id ? numberQuery(url, 'limit', 120, 500) : 48
    const before = id ? boundary(url) : null
    const asOf = before?.asOf ?? s.snapshot ?? new Date().toISOString()
    const scope = `${admin ? 'admin' : 'public'}:${id}:${hours}:${new Date(asOf).toISOString()}`
    const trend = !!id && !before && url.searchParams.get('trend') === '1'
    const { rows } = await db.query(
      `with selected as materialized (
     select wm.*,exists(select 1 from jsonb_to_recordset($5::jsonb) p(id bigint,sha256 text)
       where p.id=wm.id and p.sha256=encode(sha256(convert_to(wm.url,'UTF8')),'hex')) as pinned
     from website_monitors wm where ($1::bigint is null or wm.id=$1) and ($2 or not wm.hidden)
   ) select m.*,${observationFields},h.samples,h.successes,h.checks,h.valid_boundary,h.trend
   from selected m cross join (select coalesce($6::timestamptz,now()) as as_of) instant ${recentObservations}
   left join lateral (
     with history as materialized (
       select id,checked_at,ok,latency_ms,effective_reason,status_code,source_type from website_checks w
       where w.monitor_id=m.id and w.config_revision=m.config_revision
         and w.checked_at>=instant.as_of-$3*interval '1 hour' and w.checked_at<=instant.as_of+interval '5 seconds'
         and case when m.agent_probe_mode='off' or not m.agent_probe_status_enabled then w.source_type='worker'
          when m.pinned then w.source_type='agent' else true end
     ), marker as (
       select checked_at,id from history where checked_at=$7::timestamptz
         and encode(sha256(convert_to(m.config_revision::text||':'||id::text||':'||$8::text,'UTF8')),'hex')=$9
     )
     select count(*)::int as samples, count(*) filter(where ok)::int as successes,
       ($7::timestamptz is null or exists(select 1 from marker)) as valid_boundary,
       ${trend ? `(${trendQuery})` : 'null'} as trend,
       (select jsonb_agg(to_jsonb(t) order by checked_at desc,id desc) from
        (select id, id::text as seq, to_char(checked_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as checked_at,
            ok,latency_ms,effective_reason,status_code,source_type from history where $7::timestamptz is null or
          (checked_at,id)<(select checked_at,id from marker)
         order by history.checked_at desc,id desc limit $4) t) as checks from history
   ) h on true
   order by m.sort_order,m.id`,
      [
        id,
        admin,
        hours,
        id ? limit + 1 : limit,
        JSON.stringify(s.websitePolicy),
        asOf,
        before?.stamp ?? null,
        scope,
        before?.hash ?? null,
      ],
    )
    if (id && !rows[0]) throw notFound()
    if (before) {
      if (!rows[0].valid_boundary) throw problem(409, 'page_expired', '检查记录已变化，请返回最新记录')
      return logPage(rows[0], limit, scope)
    }
    const assignments =
      admin && rows.some((row) => row.enabled && row.agent_probe_mode !== 'off') ? await coverage(db) : null
    if (id) {
      const row = rows[0]
      return {
        ...site(row, admin, priority, assignments),
        ...logPage(row, limit, scope),
        as_of: row.as_of,
        series: createHash('sha256').update(row.config_revision).digest('hex').slice(0, 20),
        ...(trend && { trend: row.trend ?? [] }),
      }
    }
    return {
      as_of: rows[0]?.as_of ?? s.snapshot ?? new Date().toISOString(),
      websites: rows.map((row) => site(row, admin, priority, assignments)),
    }
  }
  const base = '/api/admin/websites'
  for (const [prefix, admin] of [
    ['/api/public/websites', false],
    [base, true],
  ]) {
    const permission = admin ? 'session' : 'public'
    api.route('GET', prefix, permission, (ctx) => read(null, admin, ctx.url))
    api.route('GET', prefix + '/:id', permission, (ctx) => read(parseId(ctx.params.id), admin, ctx.url))
  }
  api.route('GET', base + '/:id/history', 'session', async (ctx) => {
    const id = parseId(ctx.params.id)
    const before = ctx.url.searchParams.get('before')
    requireValue(
      before === null || (/^[1-9]\d{0,18}$/.test(before) && BigInt(before) <= 9223372036854775807n),
    )
    const { rows } = await pool.query(
      `select w.id,w.checked_at,w.ok,w.status_code,w.latency_ms,w.effective_reason,w.source_type,w.config_revision is null as unversioned
    from website_monitors m left join website_checks w on w.monitor_id=m.id and w.config_revision is distinct from m.config_revision
       and ($2::bigint is null or w.id<$2)
    where m.id=$1 order by w.id desc limit 61`,
      [id, before],
    )
    if (!rows.length) throw notFound()
    return {
      checks: rows
        .slice(0, 60)
        .filter((x) => x.id)
        .map((x) => ({ ...visibleCheck(x), unversioned: x.unversioned })),
      next: rows.length > 60 ? String(rows[59].id) : null,
    }
  })
  const refreshPolicies = s.refreshPolicies
  api.route('POST', base, 'session', async (ctx) => {
    const result = await transaction(pool, async (db) => {
      const config = await configuration(db, ctx.body)
      await db.query(`select pg_advisory_xact_lock(${locks.websites})`)
      const {
        rows: [row],
      } = await db.query(
        `insert into website_monitors(${editorKeys.join(',')},sort_order,status)
     values(${editorKeys.map((_, i) => '$' + (i + 1)).join(',')},coalesce((select max(sort_order)+1 from website_monitors),0),$${editorKeys.length + 1}) returning id`,
        [...editorValues(config), config.enabled ? 'pending' : 'paused'],
      )
      await s.audit(ctx, 'website_add', String(row.id), db)
      return read(Number(row.id), true, undefined, db)
    })
    await refreshPolicies()
    return result
  })
  api.route('PATCH', base + '/:id', 'session', async (ctx) => {
    const id = parseId(ctx.params.id)
    const result = await transaction(pool, async (db) => {
      const {
        rows: [old],
      } = await db.query('select * from website_monitors where id=$1 for update', [id])
      if (!old) throw notFound()
      const config = await configuration(db, ctx.body, old)
      await db.query(
        `update website_monitors set ${editorKeys.map((key, i) => `${key}=$${i + 2}`).join(',')},updated_at=now() where id=$1`,
        [id, ...editorValues(config)],
      )
      await s.audit(ctx, 'website_edit', String(id), db)
      return read(id, true, undefined, db)
    })
    await refreshPolicies()
    return result
  })
  api.route('DELETE', base + '/:id', 'sensitive', async (ctx) => {
    const id = parseId(ctx.params.id)
    allowed(ctx.body, ['config_revision'])
    await transaction(pool, async (db) => {
      const result = await db.query(
        'delete from website_monitors where id=$1 and ($2::text is null or config_revision::text=$2)',
        [id, ctx.body.config_revision ?? null],
      )
      if (!result.rowCount) throw stale()
      await s.audit(ctx, 'website_delete', String(id), db)
    })
    await refreshPolicies()
    return { ok: true }
  })
  api.route('POST', base + '/reorder', 'session', async (ctx) => {
    const { ids } = ctx.body
    requireValue(
      Array.isArray(ids) &&
        ids.length <= 5000 &&
        ids.every((id) => numberIn(id, 1, Number.MAX_SAFE_INTEGER)) &&
        ids.length === new Set(ids).size,
    )
    await transaction(pool, async (db) => {
      await db.query(`select pg_advisory_xact_lock(${locks.websites})`)
      const { rows } = await db.query('select id from website_monitors order by id for update')
      const present = new Set(ids)
      if (rows.length !== ids.length || rows.some((r) => !present.has(Number(r.id)))) throw stale()
      await db.query(
        `update website_monitors m set sort_order=p.position-1 from unnest($1::bigint[]) with ordinality p(id,position) where p.id=m.id`,
        [ids],
      )
      await s.audit(ctx, 'website_reorder', String(ids.length), db)
    })
    await refreshPolicies()
    return { ok: true }
  })
  api.route('POST', base + '/:id/check', 'session', async (ctx) => {
    const id = parseId(ctx.params.id)
    if (!s.limit('site:manual:' + ctx.user.uuid, 12, 60000))
      throw problem(429, 'rate_limited', '请稍后再检查')
    const {
      rows: [row],
    } = await pool.query('select * from website_monitors where id=$1', [id])
    if (!row) throw notFound()
    if (!row.enabled) throw problem(409, 'paused', '请先恢复监测')
    if (!(await runDirect(row))) throw stale()
    await s.audit(ctx, 'website_check', String(id))
    return read(id, true)
  })
}
