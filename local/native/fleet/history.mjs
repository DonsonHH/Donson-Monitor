import { problem } from '../http.mjs'
import { safeSample } from './projection.mjs'
import { rate } from './protocol.mjs'

// Keep both endpoints of a timeline. Downsample only when the range exceeds the chart budget.
const measurements = `
  with ordered as (
    select r.*, row_number() over(order by time,id) as position, count(*) over() as total
    from records r where client=$1 and time between $2 and $3
  ), selected as (
    select * from ordered where position=total or (position-1)%greatest(1,ceil(total/719.0)::bigint)=0
  )
  select r.*,coalesce(g.devices_json,legacy.devices) as gpus from selected r
    left join lateral (select devices_json from gpu_snapshots where client=r.client and time=r.time order by id desc limit 1) g on true
    left join lateral (select jsonb_agg(to_jsonb(x) order by x.device_index) devices from gpu_records x
      where g.devices_json is null and client=r.client and time=r.time) legacy on true
    order by r.time,r.id`

// Both the task and node views return exact counts, loss and mean over the whole
// range, independent of how many individual measurements are sent to the chart.
const summary = `ranked as (
    select key,time,value,row_number() over(partition by key order by time) pos,count(*) over(partition by key) as total
    from series where value between -1 and 60000
  ), aggregates as (
    select key,count(*)::integer as count,count(*) filter(where value=-1)::integer as lost,
      round(avg(value) filter(where value>=0),2)::float8 as mean_ms,
      jsonb_agg(jsonb_build_object('time',time,'value',value) order by pos)
        filter(where pos=total or (pos-1)%greatest(1,ceil(total/359.0)::bigint)=0) points
    from ranked group by key
  )`
const latency = `
  with assigned as (
    select id,name,type,sort_order from ping_tasks where all_clients<>0 or clients ? $1
  ), series as (
    select task_id as key,time,value from ping_records where client=$1 and time between $2 and $3
    union all
    select a.id,p.time,(v.value)::integer from ping_snapshots p
      cross join lateral jsonb_each_text(case when jsonb_typeof(p.values_json)='object' then p.values_json else '{}'::jsonb end) v
      join assigned a on a.id::text=v.key
    where p.client=$1 and p.time between $2 and $3 and v.value ~ '^(-1|[0-9]{1,5})$'
  ), ${summary}
  select a.id::float8,a.name,a.type,$4::integer as interval_sec,coalesce(r.count,0) as count,
    coalesce(r.lost,0) as lost,r.mean_ms,coalesce(r.points,'[]'::jsonb) as points
  from assigned a left join aggregates r on a.id=r.key order by a.sort_order,a.id`
const taskSeries = `
  with series as (
    select client as key,time,value from ping_records where task_id=$1::text::bigint and time between $2 and $3
    union all
    select client,time,(values_json->>$1::text)::integer from ping_snapshots
    where values_json ? $1::text and time between $2 and $3 and (values_json->>$1::text) ~ '^(-1|[0-9]{1,5})$'
  ), ${summary}
  select c.uuid,c.name,a.count,a.lost,a.mean_ms,a.points from aggregates a join clients c on c.uuid=a.key
  order by c.sort_order,c.name,c.uuid`
function range(s, ctx, id) {
  const hours = Number(ctx.url.searchParams.get('hours') ?? 24)
  if (!Number.isInteger(hours) || hours < 1 || hours > 744)
    throw problem(400, 'invalid_hours', '请选择 1 至 744 小时')
  rate(s, 'history:' + ctx.ip, 60, ctx)
  const end = s.snapshot ? Date.parse(s.snapshot) : Date.now()
  return { hours, values: [id, new Date(end - hours * 3600_000), new Date(s.snapshot ? end : end + 60_000)] }
}
export async function taskTimeline(s, ctx, id) {
  const { hours, values } = range(s, ctx, String(id))
  return { hours, series: (await s.pool.query(taskSeries, values)).rows }
}
export function mountHistory(s, visible, getInterval) {
  for (const admin of [true, false]) {
    s.api.route(
      'GET',
      `/api/${admin ? 'admin' : 'public'}/nodes/:uuid/history`,
      admin ? 'session' : 'public',
      async (ctx) => {
        const uuid = ctx.params.uuid
        const missing = () => problem(404, 'node_not_found', '未找到节点')
        if (!visible(uuid, admin)) throw missing()
        const { hours, values } = range(s, ctx, uuid)
        const [records, pings] = await Promise.all([
          s.pool.query(measurements, values),
          s.pool.query(latency, [...values, getInterval()]),
        ])
        if (!visible(uuid, admin)) throw missing()
        return { hours, samples: records.rows.map(safeSample), pings: pings.rows }
      },
    )
  }
}
