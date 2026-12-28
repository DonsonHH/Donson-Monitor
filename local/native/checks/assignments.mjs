import { targetUrl } from './outbound.mjs'

const maxSitesPerProbe = 20

// Installed probes accept 20 sites. Keep the first visible delegate per
// region inside the global candidate limit. Explicit selection may use
// hidden nodes. A single probe and the administrator use the same ordering.
const candidates = `with ranked as (
 select uuid,row_number() over(order by sort_order,name,uuid) as position,
  row_number() over(partition by coalesce(nullif(region,''),uuid) order by sort_order,name,uuid) as regional
 from clients where hidden=0
)
select m.id,m.name,m.url,m.method,m.expected_status_min,m.expected_status_max,m.timeout_sec,m.interval_sec,
       m.config_revision,r.wire_id,d.delegates
from website_monitors m join monitor_local.probe_routes r on r.monitor_id=m.id and r.revision=m.config_revision
cross join lateral (
 select array_agg(c.uuid) as delegates from clients c
 where ($1::text is null or c.uuid=$1) and (
  (m.agent_probe_mode='selected' and m.agent_probe_clients ? c.uuid)
  or (m.agent_probe_mode='country_auto' and exists(select 1 from ranked v where v.uuid=c.uuid
    and v.regional=1 and v.position<=m.agent_probe_limit)))
) d
where m.enabled and m.agent_probe_mode<>'off' and d.delegates is not null
order by m.sort_order,m.id`

async function allocate(db, uuid) {
  const { rows } = await db.query(candidates, [uuid])
  const used = new Map()
  const coverage = new Map()
  const tasks = []
  for (const { delegates, ...row } of rows) {
    try {
      targetUrl(row.url, row.method)
    } catch {
      continue
    }
    let assigned = 0
    for (const client of delegates) {
      const count = used.get(client) ?? 0
      if (count >= maxSitesPerProbe) continue
      used.set(client, count + 1)
      assigned++
    }
    if (uuid !== null) {
      if (assigned) tasks.push(row)
      if (tasks.length === maxSitesPerProbe) break
    } else coverage.set(row.id, { assigned, limited: delegates.length - assigned })
  }
  return { tasks, coverage }
}

export async function assigned(db, uuid) {
  return (await allocate(db, uuid)).tasks
}

export async function coverage(db) {
  return (await allocate(db, null)).coverage
}
