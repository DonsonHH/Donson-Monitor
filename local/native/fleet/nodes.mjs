import { randomBytes, randomUUID } from 'node:crypto'
import { problem } from '../http.mjs'
import { fingerprint } from './protocol.mjs'
import { applyMetadata } from './storage.mjs'

const textLimit = {
  name: 128,
  group: 128,
  region: 128,
  remark: 1000,
  public_remark: 1000,
  currency: 16,
  tags: 1000,
}
const integers = {
  traffic_limit: [0, Number.MAX_SAFE_INTEGER],
  billing_cycle: [-1, 32767],
  traffic_reset_day: [1, 31],
}
const modes = new Set(['sum', 'up', 'down', 'max', 'min', 'unlimited'])
function trafficMode(value) {
  if (modes.has(value)) return true
  if (typeof value !== 'string') return false
  const bandwidth = /^bandwidth:(\d{1,7}(?:\.\d{1,6})?)(?:M|G)bps$/.exec(value)
  return bandwidth !== null && Number(bandwidth[1]) > 0
}
const token = () => randomBytes(32).toString('hex')
const missing = () => problem(404, 'node_not_found', '未找到节点')
export const invalid = (message = '请检查填写的信息') => problem(400, 'invalid_input', message)
export function text(value, limit, required = false) {
  if (typeof value !== 'string' || value.length > limit || /[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value))
    throw invalid()
  const result = value.trim()
  if (required && (!result || /[\r\n]/.test(result))) throw invalid('请输入有效的名称')
  return result
}
function tags(value) {
  const entries = [
    ...new Set(
      value
        .split(/[,;，；]/)
        .map((v) => v.trim())
        .filter(Boolean),
    ),
  ]
  if (entries.length > 50 || entries.some((t) => t.length > 64))
    throw invalid('最多填写 50 个标签，每个不超过 64 个字符')
  return entries.join(';')
}
function expiration(value) {
  if (value === null || value === '') return null
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d{1,6})?)?(?:Z|[+-]\d\d:\d\d))?$/.test(value) ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value.slice(0, 10)).toISOString().slice(0, 10) !== value.slice(0, 10)
  )
    throw invalid('请输入有效的到期时间')
  // The date reel selects a billing day in China. Preserve an explicit
  // timestamp from older clients, including its original instant for alerts.
  return new Date(value.length === 10 ? `${value}T00:00:00+08:00` : value).toISOString()
}
function editable(input, create = false) {
  const patch = {}
  for (const [key, value] of Object.entries(input)) {
    if (Object.hasOwn(textLimit, key)) {
      const string = text(value, textLimit[key], key === 'name')
      patch[key] = key === 'tags' ? tags(string) : string
    } else if (Object.hasOwn(integers, key)) {
      const [min, max] = integers[key]
      if (!Number.isSafeInteger(value) || value < min || value > max)
        throw invalid('请核对流量上限、重置日和计费周期')
      patch[key] = value
    } else if (key === 'auto_renewal' || key === 'hidden') {
      if (typeof value !== 'boolean') throw invalid()
      patch[key] = Number(value)
    } else if (key === 'price') {
      if (!Number.isFinite(value) || value > 1e9 || (value < 0 && value !== -1))
        throw invalid('请输入有效的价格')
      patch.price = value
    } else if (key === 'traffic_limit_type' && trafficMode(value)) patch.traffic_limit_type = value
    else if (key === 'expired_at') patch.expired_at = expiration(value)
    else throw invalid('包含不支持的字段')
  }
  if (!Object.keys(patch).length || (create && !patch.name)) throw invalid('请填写节点名称')
  return patch
}

export function validIds(input, known, complete = true) {
  if (!Array.isArray(input) || !input.length || input.length > 5000 || new Set(input).size !== input.length)
    throw invalid('请选择有效的项目')
  if ((complete && known.size !== input.length) || input.some((id) => !known.has(id)))
    throw problem(409, 'list_changed', '列表已更新，请刷新后再试')
  return input
}

async function clearHistory(db, uuid) {
  for (const table of ['records', 'gpu_records', 'gpu_snapshots', 'ping_records', 'ping_snapshots'])
    await db.query(`delete from ${table} where client=$1`, [uuid])
}
async function detach(db, uuid) {
  // An empty selected cohort is not a valid website policy. Do not silently switch
  // its source or leave the operator with a policy that cannot be saved again.
  const sole = await db.query(
    `select id from website_monitors where agent_probe_mode='selected'
    and agent_probe_clients ? $1 and agent_probe_clients-$1::text='[]'::jsonb for update`,
    [uuid],
  )
  if (sole.rowCount) throw problem(409, 'sole_probe', '该节点是网站的唯一指定探针，请先在网站设置中更换探针')
  // Empty rule.clients means all clients. Never broaden a targeted load rule when
  // its final node leaves; remove the exhausted rule instead.
  await db.query(`delete from load_notifications where clients ? $1 and clients-$1::text='[]'::jsonb`, [uuid])
  await db.query(`update load_notifications set clients=clients-$1::text where clients ? $1`, [uuid])
  await db.query(`update ping_tasks set clients=clients-$1::text where clients ? $1`, [uuid])
  await db.query(
    `update website_monitors set agent_probe_clients=agent_probe_clients-$1::text
    where agent_probe_clients ? $1`,
    [uuid],
  )
  await db.query(`delete from expiry_notifications where client=$1`, [uuid])
  await db.query(`delete from offline_notifications where client=$1`, [uuid])
  await clearHistory(db, uuid)
  await db.query(`delete from clients where uuid=$1`, [uuid])
}

export function mountNodes(s, state) {
  const path = '/api/admin/nodes'
  const route = s.api.route
  const edit = (ctx, action, work) =>
    state.mutate(ctx, action, async (db) => {
      const { uuid } = ctx.params
      const result = await db.query('select uuid from clients where uuid=$1 for update', [uuid])
      if (!result.rowCount) throw missing()
      return work(db, uuid)
    })
  route('POST', path, 'sensitive', (ctx) =>
    state.mutate(ctx, 'node_create', async (db) => {
      const fields = editable(ctx.body, true),
        uuid = randomUUID(),
        value = token()
      await db.query(
        `insert into clients(uuid,name,sort_order,token_hash,token_rotated_at)
      select $1,$2,coalesce(max(sort_order),0)+1,$3,now() from clients`,
        [uuid, fields.name, fingerprint(value)],
      )
      await applyMetadata(db, uuid, fields)
      return { response: () => ({ client: state.row(uuid, true), token: value }) }
    }),
  )
  route('PATCH', path + '/:uuid', 'session', (ctx) =>
    edit(ctx, 'node_edit', async (db, uuid) => {
      await applyMetadata(db, uuid, editable(ctx.body))
      return { response: () => ({ client: state.row(uuid, true) }) }
    }),
  )
  route('POST', path + '/:uuid/rotate', 'sensitive', (ctx) =>
    edit(ctx, 'node_rotate', async (db, uuid) => {
      const value = token()
      await db.query(
        `update clients set token=null,token_hash=$2,token_rotated_at=now(),token_last_used_at=null,
      token_last_used_ip=null,updated_at=now() where uuid=$1`,
        [uuid, fingerprint(value)],
      )
      return { disconnect: uuid, response: () => ({ token: value }) }
    }),
  )
  route('DELETE', path + '/:uuid', 'sensitive', (ctx) =>
    edit(ctx, 'node_delete', async (db, uuid) => {
      await detach(db, uuid)
      return { disconnect: uuid }
    }),
  )
  route('DELETE', path + '/:uuid/history', 'sensitive', (ctx) =>
    edit(ctx, 'node_history_clear', async (db, uuid) => {
      await clearHistory(db, uuid)
      return { clear: uuid }
    }),
  )
  route('PUT', path + '/order', 'session', (ctx) =>
    state.mutate(ctx, 'node_reorder', async (db) => {
      const ids = validIds(ctx.body.uuids, state.roster)
      await db.query(
        `update clients c set sort_order=x.pos,updated_at=now() from unnest($1::text[]) with ordinality x(uuid,pos)
      where x.uuid=c.uuid and c.sort_order<>x.pos`,
        [ids],
      )
      return { detail: `${ids.length} nodes` }
    }),
  )
  route('POST', path + '/visibility', 'session', (ctx) =>
    state.mutate(ctx, 'node_visibility', async (db) => {
      const ids = validIds(ctx.body.uuids, state.roster, false)
      if (typeof ctx.body.hidden !== 'boolean') throw invalid()
      await db.query('update clients set hidden=$2,updated_at=now() where uuid=any($1::text[])', [
        ids,
        Number(ctx.body.hidden),
      ])
      return { detail: `${ids.length} ${ctx.body.hidden ? 'hidden' : 'visible'}` }
    }),
  )
}
