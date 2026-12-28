import { transaction } from '../transaction.mjs'
import { problem } from '../http.mjs'
import { configured, deliver } from './delivery.mjs'
import { websiteEvents, offlineEvents, expiryEvents, loadEvents, addressEvents } from './events.mjs'

const system = { user: null }
async function channel(db) {
  const { rows } =
    await db.query(`select key,value from settings where key='notification_method' or key like 'telegram\\_%'
      or key like 'webhook\\_%' or key like 'email\\_smtp\\_%'`)
  return Object.fromEntries(rows.map((row) => [row.key, row.value]))
}
// Lock the owner at claim and completion, never during delivery. A lease on an
// old target must not mark a newly configured rule or website as notified.
async function lockNotice(db, { row, action }, fleet) {
  // Pair each guard with the only update it authorizes in this transaction.
  const lock = async (query, args, mark) => ((await db.query(query, args)).rowCount === 1 ? mark : null)
  switch (action) {
    case 'website_down':
    case 'website_recovery':
      return lock(
        `select 1 from website_monitors where id=$1 and enabled and config_revision=$2 and status=$3
       and date_trunc('milliseconds',last_notified_at) is not distinct from $4::timestamptz
       and date_trunc('milliseconds',down_since) is not distinct from $5::timestamptz for update`,
        [row.id, row.config_revision, row.status, row.last_notified_at, row.down_since],
        () =>
          db.query(
            'update website_monitors set last_notified_at=case when $2 then now() else null end where id=$1',
            [row.id, action === 'website_down'],
          ),
      )
    case 'offline_notify':
    case 'online_notify':
      if (action === 'offline_notify' && fleet.isOnline?.(row.client)) return null
      return lock(
        `select 1 from offline_notifications where client=$1 and enable<>0 and grace_period=$2
       and date_trunc('milliseconds',last_notified) is not distinct from $3::timestamptz for update`,
        [row.client, row.grace_period, row.last_notified],
        () =>
          db.query(
            'update offline_notifications set last_notified=case when $2 then now() else null end where client=$1',
            [row.client, action === 'offline_notify'],
          ),
      )
    case 'expiry_notify':
      return lock(
        `select 1 from expiry_notifications n join clients c on c.uuid=n.client
       where n.client=$1 and n.enable<>0 and n.advance_days=$2 and date_trunc('milliseconds',c.expired_at)=$3
       and date_trunc('milliseconds',n.last_notified) is not distinct from $4::timestamptz for update`,
        [row.client, row.advance_days, row.expired_at, row.last_notified],
        () => db.query('update expiry_notifications set last_notified=now() where client=$1', [row.client]),
      )
    case 'load_notify':
      return lock(
        `select 1 from load_notifications where id=$1 and metric=$2 and threshold=$3 and ratio=$4 and interval_min=$5
        and clients=$6::jsonb for update`,
        [row.id, row.metric, row.threshold, row.ratio, row.interval_min, JSON.stringify(row.clients)],
        () => db.query('update load_notifications set last_notified=now() where id=$1', [row.id]),
      )
    case 'ip_change':
      return lock(
        `select 1 from clients where uuid=$1 and exists(select 1 from settings where key='enable_ip_change_notification' and value='true') for key share`,
        [row.client],
        () => {}, // The in-memory change is removed only after commit.
      )
    default:
      return null
  }
}

export function notifications(s, priority, io, signal) {
  const streaks = new Map(),
    changes = new Map()
  let cursor = 0
  const send = async (config, event) => {
    if (signal.aborted || s.snapshot) return false
    // The isolated service can only talk to an explicitly injected sink.
    if (s.sandbox) return Boolean(io.testing && io.send && (await io.send(config, event)))
    return deliver(config, event, { origin: s.origin, signal })
  }
  async function sendTest(ctx) {
    const config = await channel(s.pool)
    if (!configured(config)) throw problem(409, 'incomplete_channel', '请先保存并启用完整的通知渠道')
    const ok = await send(config, {
      action: 'test',
      name: '',
      time: new Date().toISOString(),
      title: '测试通知',
      body: '这是一条来自监控站的测试通知。',
    })
    await s.audit(ctx, 'notification_test', ok ? '成功' : '失败')
    if (!ok) throw problem(502, 'delivery_failed', '发送未获确认，请检查渠道设置和网络')
  }
  async function dispatch(notice) {
    const { key, id, repeat, action, row } = notice
    const permission = await transaction(s.pool, async (db) => {
      const mark = await lockNotice(db, notice, s.fleet)
      if (!mark) return null
      const config = await channel(db)
      if (!configured(config)) {
        if (config.notification_method === 'none' && key.startsWith('website:')) {
          await mark()
          await s.audit(system, action, '仅记录', db)
        }
        return null
      }
      const {
        rows: [{ claim }],
      } = await db.query('select public.cfm_claim_notification_delivery($1,$2,now(),$3) as claim', [
        key,
        id,
        repeat,
      ])
      return claim.token ? { config, claim } : null
    })
    if (!permission) return 0
    const { config, claim } = permission
    const sent = claim.delivered || (await send(config, notice).catch(() => false))
    const completed = await transaction(s.pool, async (db) => {
      const mark = await lockNotice(db, notice, s.fleet)
      if (claim.claimed) {
        const {
          rows: [{ recorded }],
        } = await db.query(
          'select public.cfm_complete_notification_delivery($1,$2,$3,$4,now(),$5) as recorded',
          [key, id, claim.token, sent, repeat],
        )
        if (!recorded) return false
      } else {
        const existing = await db.query(
          "select 1 from cfm_internal.notification_delivery_state where key=$1 and event_id=$2 and claim_token=$3 and status='sent' and retired_at is null for update",
          [key, id, claim.token],
        )
        if (!existing.rowCount) return false
      }
      if (!mark) return false
      if (sent) await mark()
      await s.audit(system, sent ? action : 'notification_failed', sent ? '已发送' : action, db)
      return sent
    })
    if (completed && action === 'ip_change' && changes.get(row.client) === Date.parse(id))
      changes.delete(row.client)
    if (!sent) throw Error('Notification not acknowledged')
    return completed ? 1 : 0
  }
  async function run(db, settings, deadline) {
    const active = await channel(db)
    const ready = configured(active)
    if (!ready && active.notification_method !== 'none') {
      streaks.clear()
      changes.clear()
      return 0
    }
    const notices = await websiteEvents(db, priority)
    if (ready) {
      notices.push(
        ...(await offlineEvents(db, s.fleet, settings, streaks)),
        ...(await expiryEvents(db)),
        ...(await loadEvents(db)),
      )
      if (settings.enable_ip_change_notification === 'true')
        notices.push(...(await addressEvents(db, changes)))
      else changes.clear()
    } else {
      streaks.clear()
      changes.clear()
    }
    let sent = 0,
      failed = false
    for (
      let i = 0;
      i < Math.min(notices.length, 100) && !signal.aborted && performance.now() + 10000 < deadline;
      i++
    ) {
      const item = notices[cursor % notices.length]
      cursor = (cursor + 1) % notices.length
      try {
        sent += await dispatch(item)
      } catch {
        failed = true
      }
    }
    if (failed) throw Error('Alerting incomplete')
    return sent
  }
  async function ipChanged(uuid) {
    if (s.snapshot || (!s.schedule && !(s.sandbox && io.testing)) || signal.aborted) return
    const { rowCount } = await s.pool.query(
      "select 1 from settings where key='enable_ip_change_notification' and value='true'",
    )
    if (rowCount && (changes.size < 1024 || changes.has(uuid))) changes.set(uuid, Date.now())
  }
  return { sendTest, run, ipChanged }
}
