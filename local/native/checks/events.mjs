import { defaultOfflineRounds } from '../channel.mjs'
import { health, observationFields, recentObservations } from './websites.mjs'

const names = { cpu: 'CPU', ram: '内存', disk: '磁盘', temp: '温度', load: '负载' }
const iso = (time) => new Date(time).toISOString()
function event(row, action, title, detail, key, id, repeat = 0) {
  return {
    row,
    key,
    id,
    repeat,
    action,
    title,
    name: row.name,
    body: `${title}\n${row.name}\n${detail}`,
    time: iso(Date.now()),
  }
}
export async function websiteEvents(db, priority) {
  const { rows } = await db.query(`select m.*,${observationFields} from website_monitors m
   cross join (select now() as as_of) instant ${recentObservations}
   where m.enabled and (m.status='down' or m.last_notified_at is not null) order by m.id`)
  const events = []
  for (const row of rows) {
    const observed = health(row, priority)
    const key = `website:${row.id}`
    if (
      observed.status === 'down' &&
      row.status === 'down' &&
      !row.last_notified_at &&
      row.down_since &&
      row.as_of - row.down_since >= row.grace_period_sec * 1000
    ) {
      events.push(
        event(
          row,
          'website_down',
          '网站检查异常',
          `持续 ${Math.floor((row.as_of - row.down_since) / 1000)} 秒${observed.last_status_code ? '，HTTP ' + observed.last_status_code : ''}`,
          key,
          `down:${row.config_revision}:${iso(row.down_since)}`,
        ),
      )
    } else if (observed.status === 'up' && row.status === 'up' && row.last_notified_at) {
      events.push(
        event(
          row,
          'website_recovery',
          '网站已恢复',
          `本次耗时 ${observed.last_latency_ms ?? '—'} ms`,
          key,
          `recovery:${row.config_revision}:${iso(row.last_notified_at)}`,
        ),
      )
    }
  }
  return events
}

export async function offlineEvents(db, fleet, settings, streaks) {
  if (!fleet?.online || fleet.ready?.() === false) {
    streaks.clear()
    return []
  }
  const latest = await fleet.online()
  if (!(latest instanceof Map)) {
    streaks.clear()
    return []
  }
  const rounds = Math.min(10, Math.max(1, Number(settings.offline_confirm_rounds) || defaultOfflineRounds))
  const { rows } = await db.query(`select n.*,c.name,c.created_at,now() as instant,
    (select time from records where client=n.client order by time desc limit 1) as persisted
    from offline_notifications n join clients c on c.uuid=n.client where n.enable<>0 order by n.client`)
  const events = []
  const previous = new Map(streaks)
  streaks.clear()
  for (const row of rows) {
    const seen = Math.max(latest.get(row.client) || 0, row.persisted?.getTime() || 0)
    const reference = seen || (settings.offline_notify_never_reported === 'true' && row.created_at.getTime())
    if (!reference) continue
    const lapse = row.instant.getTime() - reference
    const key = 'offline:' + row.client
    if (lapse >= Math.max(30, row.grace_period) * 1000 && !fleet.isOnline?.(row.client)) {
      if (row.last_notified) continue
      const old = previous.get(row.client)
      const count = old?.reference === reference && old.grace === row.grace_period ? old.count + 1 : 1
      streaks.set(row.client, { reference, count, grace: row.grace_period })
      if (count >= rounds)
        events.push(
          event(
            row,
            'offline_notify',
            '节点离线',
            seen ? `已 ${Math.floor(lapse / 60_000)} 分钟未上报` : '尚未收到首次上报',
            key,
            'offline:' + iso(reference),
          ),
        )
    } else if (row.last_notified && seen > row.last_notified.getTime())
      events.push(
        event(
          row,
          'online_notify',
          '节点已恢复',
          '已收到新的上报',
          key,
          'recovery:' + iso(row.last_notified),
        ),
      )
  }
  return events
}
export async function expiryEvents(db) {
  const { rows } = await db.query(`select n.*, c.name,c.expired_at,
   ceil(extract(epoch from (c.expired_at-now()))/86400)::int as days
   from expiry_notifications n join clients c on c.uuid=n.client
   where n.enable<>0 and c.expired_at between now() and now()+n.advance_days*interval '1 day'
    and (n.last_notified is null or n.last_notified<c.expired_at-n.advance_days*interval '1 day') order by c.expired_at,n.client`)
  return rows.map((row) =>
    event(
      row,
      'expiry_notify',
      '节点即将到期',
      `还剩 ${row.days} 天`,
      'expiry:' + row.client,
      iso(row.expired_at),
    ),
  )
}
export async function loadEvents(db) {
  // Evaluate all nodes in a rule together. Missing temperature, load and totals
  // are excluded from both numerator and denominator. One sample is insufficient.
  const { rows } =
    await db.query(`select r.*,c.uuid as client,c.name as node_name,stats.samples,stats.exceeded
   from load_notifications r join clients c on r.clients='[]'::jsonb or r.clients ? c.uuid
   cross join lateral (
     select count(value)::int as samples,count(*) filter(where value>=r.threshold)::int as exceeded from (
       select case r.metric when 'cpu' then nullif(cpu,-1) when 'ram' then case when ram>=0 and ram_total>0 then 100.0*ram/ram_total end
        when 'disk' then 100.0*disk/nullif(disk_total,0) when 'temp' then temp when 'load' then load end as value
       from records where client=c.uuid and time between now()-r.interval_min*interval '1 minute' and now()
     ) measurements
   ) stats
   where stats.samples>=2 and stats.exceeded>=r.ratio*stats.samples
   order by r.id,c.uuid`)
  return rows.map((row) =>
    event(
      { ...row, name: row.node_name },
      'load_notify',
      row.name,
      `${names[row.metric]} 在 ${row.interval_min} 分钟内有 ${row.exceeded}/${row.samples} 次达到 ${row.threshold}`,
      `load:${row.id}:${row.client}`,
      `${row.metric}:${row.threshold}:${row.ratio}:${row.interval_min}`,
      row.interval_min * 60_000,
    ),
  )
}
export async function addressEvents(db, changes) {
  const events = []
  for (const [client, time] of changes) if (Date.now() - time > 15 * 60_000) changes.delete(client)
  if (!changes.size) return events
  const { rows } = await db.query('select name,uuid as client from clients where uuid=any($1::text[])', [
    [...changes.keys()],
  ])
  for (const row of rows)
    events.push(
      event(
        row,
        'ip_change',
        '节点地址变更',
        '请在管理端核对最新网络信息',
        'ip:' + row.client,
        iso(changes.get(row.client)),
      ),
    )
  return events
}
