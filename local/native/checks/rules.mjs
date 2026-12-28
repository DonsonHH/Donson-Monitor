import { transaction } from '../transaction.mjs'
import { problem } from '../http.mjs'
import { requireValue, allowed, parseId, validName, numberIn, confirmedClients } from './validation.mjs'

const ruleFields = ['name', 'clients', 'metric', 'threshold', 'ratio', 'interval_min']
const ruleOutput = 'id::float8 as id,name,clients,metric,threshold,ratio,interval_min,last_notified'
const nodeRules = [
  ['offline', 'grace_period', 30, 86400],
  ['expiry', 'advance_days', 1, 365],
]
const missing = () => problem(404, 'rule_missing', '找不到这个告警规则')

async function saveLoad(db, body, id) {
  allowed(body, ruleFields)
  let rule = { clients: [], metric: 'cpu', threshold: 80, ratio: 0.8, interval_min: 15 }
  if (id) {
    const {
      rows: [previous],
    } = await db.query('select * from load_notifications where id=$1 for update', [id])
    if (!previous) throw missing()
    rule = previous
  }
  const next = { ...rule, ...body }
  next.name = validName(next.name)
  requireValue(['cpu', 'ram', 'disk', 'load', 'temp'].includes(next.metric), '请选择有效的指标')
  requireValue(
    Number.isFinite(next.threshold) &&
      next.threshold > 0 &&
      next.threshold <= (['cpu', 'ram', 'disk'].includes(next.metric) ? 100 : 100000),
    '请检查告警阈值',
  )
  requireValue(
    Number.isFinite(next.ratio) && next.ratio > 0 && next.ratio <= 1,
    '超限比例应大于 0 且不超过 100%',
  )
  requireValue(numberIn(next.interval_min, 1, 1440), '统计窗口应为 1 到 1440 分钟')
  await confirmedClients(db, next.clients, 1000)
  const values = ruleFields.map((key) => (key === 'clients' ? JSON.stringify(next[key]) : next[key]))
  const result = id
    ? await db.query(
        `update load_notifications set name=$1, clients=$2,metric=$3,threshold=$4,ratio=$5,interval_min=$6,
    last_notified=case when row(clients,metric,threshold,ratio,interval_min) is distinct from row($2::jsonb,$3::text,$4::float8,$5::float8,$6::int) then null else last_notified end
    where id=$7 returning ${ruleOutput}`,
        [...values, id],
      )
    : await db.query(
        `insert into load_notifications(${ruleFields.join(',')}) values($1,$2,$3,$4,$5,$6) returning ${ruleOutput}`,
        values,
      )
  return result.rows[0]
}
async function readRules(db) {
  const {
    rows: [rules],
  } = await db.query(`select
  coalesce((select jsonb_agg(jsonb_build_object('client',client,'enable',enable<>0,'grace_period',grace_period,'last_notified',last_notified) order by client) from offline_notifications),'[]') as offline,
  coalesce((select jsonb_agg(jsonb_build_object('client',client,'enable',enable<>0,'advance_days',advance_days,'last_notified',last_notified) order by client) from expiry_notifications),'[]') as expiry,
  coalesce((select jsonb_agg(to_jsonb(rule) order by rule.id) from (select ${ruleOutput} from load_notifications) rule),'[]') as load`)
  return rules
}
export function alertRoutes(s, sendTest) {
  const { api, pool } = s
  const base = '/api/admin/alerts'
  api.route('GET', base, 'session', () => readRules(pool))
  for (const [kind, field, min, max] of nodeRules) {
    api.route('PUT', base + '/' + kind, 'session', async (ctx) => {
      allowed(ctx.body, ['items'])
      const { items } = ctx.body
      requireValue(Array.isArray(items) && items.length > 0 && items.length <= 1000)
      for (const row of items) {
        allowed(row, ['client', 'enable', field])
        requireValue(typeof row.enable === 'boolean' && numberIn(row[field], min, max), '请检查时间范围')
      }
      await transaction(pool, async (db) => {
        await confirmedClients(
          db,
          items.map((row) => row.client),
          1000,
        )
        await db.query(
          `insert into ${kind}_notifications as old (client,enable,${field})
         select client,enable::int,${field} from jsonb_to_recordset($1::jsonb) as t(client text,enable boolean,${field} int) order by client
         on conflict(client) do update set enable=excluded.enable,${field}=excluded.${field},
             last_notified=case when old.enable=excluded.enable and old.${field}=excluded.${field} then old.last_notified else null end`,
          [JSON.stringify(items)],
        )
        await s.audit(ctx, kind + '_edit', String(items.length), db)
      })
      return { ok: true }
    })
  }
  api.route('POST', base + '/load', 'session', async (ctx) => {
    return transaction(pool, async (db) => {
      const row = await saveLoad(db, ctx.body)
      await s.audit(ctx, 'load_add', String(row.id), db)
      return row
    })
  })
  api.route('PATCH', base + '/load/:id', 'session', async (ctx) => {
    return transaction(pool, async (db) => {
      const row = await saveLoad(db, ctx.body, parseId(ctx.params.id))
      await s.audit(ctx, 'load_edit', String(row.id), db)
      return row
    })
  })
  api.route('DELETE', base + '/load/:id', 'sensitive', async (ctx) => {
    const id = parseId(ctx.params.id)
    await transaction(pool, async (db) => {
      const { rowCount } = await db.query('delete from load_notifications where id=$1', [id])
      if (!rowCount) throw missing()
      await s.audit(ctx, 'load_delete', String(id), db)
    })
    return { ok: true }
  })
  api.route('POST', base + '/test', 'sensitive', async (ctx) => {
    allowed(ctx.body, [])
    if (s.sandbox || s.snapshot) throw problem(409, 'isolated', '预览环境不发送通知')
    if (!s.limit('alert:test:' + ctx.user.uuid, 3, 60000)) throw problem(429, 'rate_limited', '请稍后再试')
    await sendTest(ctx)
    return { ok: true }
  })
}
