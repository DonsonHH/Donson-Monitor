import { problem } from './http.mjs'

// A node can report several times per bucket. Average its rate first, then add
// the rates of distinct reporters. Never turn a missing bucket into zero traffic.
const series = `
  with per_node as (
    select date_bin($1::integer * interval '1 second', r.time, timestamp with time zone 'epoch') as bucket,
           r.client, avg(nullif(r.net_in,-1)) as down, avg(nullif(r.net_out,-1)) as up
      from public.records r join public.clients c on c.uuid=r.client
     where ($2 or c.hidden=0) and r.time>$3::timestamptz-$4::int*interval '1 hour'
       and r.time<=$3::timestamptz
     group by bucket,r.client
  )
  select bucket as time, round(sum(down))::float8 as down, round(sum(up))::float8 as up,
         count(*)::int as reporters
    from per_node group by bucket order by bucket`

export function registerThroughput({ api, pool, snapshot, limit }) {
  const pending = new Map()
  function read(admin) {
    return async ({ url, ip }) => {
      const hours = Number(url.searchParams.get('hours') ?? '6')
      if (![1, 6, 24, 72].includes(hours)) throw problem(400, 'invalid_range', '时间范围不正确')
      if (!limit('history:network:' + ip, 30, 60000)) throw problem(429, 'rate_limited', '查询过于频繁')
      const key = `${admin}:${hours}`
      // Coalesce concurrent requests only. Later reads must observe visibility changes.
      if (!pending.has(key)) {
        const until = snapshot ?? new Date().toISOString()
        const interval = Math.max(60, Math.ceil((hours * 3600) / 160))
        const request = pool
          .query(series, [interval, admin, until, hours])
          .then(({ rows }) => ({ hours, until, interval, samples: rows }))
          .finally(() => pending.delete(key))
        pending.set(key, request)
      }
      return pending.get(key)
    }
  }
  api.route('GET', '/api/public/throughput', 'public', read(false))
  api.route('GET', '/api/admin/throughput', 'session', read(true))
}
