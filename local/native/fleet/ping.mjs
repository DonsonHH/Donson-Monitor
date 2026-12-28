import { hostname, targetUrl } from '../checks/outbound.mjs'
import { problem } from '../http.mjs'
import { active } from './tasks.mjs'
import { validIds, invalid, text } from './nodes.mjs'
import { taskTimeline } from './history.mjs'

const fields = new Set(['name', 'type', 'target', 'all_clients', 'clients'])
const missing = () => problem(404, 'task_not_found', '未找到任务')
function taskId(ctx) {
  const id = Number(ctx.params.id)
  if (!Number.isSafeInteger(id) || id < 1 || String(id) !== ctx.params.id) throw missing()
  return id
}
function taskInput(body, roster, existing) {
  if (!Object.keys(body).length || Object.keys(body).some((k) => !fields.has(k)))
    throw invalid('请检查任务字段')
  const input = { ...existing, ...body }
  const name = text(input.name, 128, true),
    target = text(input.target, 512, true),
    type = input.type
  try {
    if (type === 'tcp') {
      if (!/^(?:\[[\da-f:]+\]|[^\s:/?#@]+):\d{1,5}$/i.test(target)) throw Error()
      targetUrl('tcp://' + target, 'TCP')
    } else if (type === 'http') targetUrl(target)
    else if (type === 'icmp') hostname(target)
    else throw Error()
  } catch {
    throw invalid('请选择允许的公网目标，TCP 必须填写端口')
  }
  const all_clients = input.all_clients ?? false
  if (typeof all_clients !== 'boolean') throw invalid()
  const clients = all_clients ? [] : input.clients
  if (
    !Array.isArray(clients) ||
    clients.length > 500 ||
    (!all_clients && !clients.length) ||
    new Set(clients).size !== clients.length ||
    clients.some((id) => !roster.has(id))
  )
    throw invalid('请选择有效的探针节点')
  return [name, target, type, Number(all_clients), JSON.stringify(clients)]
}
async function create(db, values, interval, order) {
  const {
    rows: [row],
  } = await db.query(
    `insert into ping_tasks(name,target,type,all_clients,clients,interval_sec,sort_order)
    select $1,$2,$3,$4,$5,$6,coalesce($7,max(sort_order)+1,1) from ping_tasks returning id`,
    [...values, interval, order],
  )
  return Number(row.id)
}

export function mountPing(s, state) {
  const route = s.api.route,
    path = '/api/admin/ping'
  const view = (task) => ({ ...task, interval_sec: state.cfg.pingSec })
  const list = (archived) => [...state.tasks.values()].filter((t) => active(t) !== archived)
  const taskResponse = (id, previous_id) => ({
    detail: `task ${id}`,
    response: () => ({ task: view(state.tasks.get(id)), previous_id }),
  })
  route('GET', path, 'session', (ctx) => ({
    tasks: list(ctx.url.searchParams.get('archived') === '1').map(view),
  }))
  route('GET', path + '/:id/history', 'session', (ctx) => {
    const id = taskId(ctx)
    if (!state.tasks.has(id)) throw missing()
    return taskTimeline(s, ctx, id)
  })
  route('POST', path, 'session', (ctx) =>
    state.mutate(ctx, 'ping_create', async (db) => {
      const input = taskInput(ctx.body, state.roster)
      return taskResponse(await create(db, input, state.cfg.pingSec))
    }),
  )
  route('PATCH', path + '/:id', 'session', (ctx) =>
    state.mutate(ctx, 'ping_edit', async (db) => {
      const id = taskId(ctx),
        before = state.tasks.get(id)
      if (!before || !active(before)) throw missing()
      const values = taskInput(ctx.body, state.roster, before)
      if (before.target !== values[1] || before.type !== values[2]) {
        // The deployed Go wire echoes an integer only. Retire it on retargeting;
        // old measurements stay readable and a delayed reply cannot move targets.
        await db.query(`update ping_tasks set all_clients=0,clients='[]' where id=$1`, [id])
        return taskResponse(await create(db, values, state.cfg.pingSec, before.sort_order), id)
      }
      await db.query(
        'update ping_tasks set name=$1,target=$2,type=$3,all_clients=$4,clients=$5 where id=$6',
        [...values, id],
      )
      return taskResponse(id)
    }),
  )
  route('DELETE', path + '/:id', 'sensitive', (ctx) =>
    state.mutate(ctx, 'ping_delete', async (db) => {
      const id = taskId(ctx)
      if (!state.tasks.has(id)) throw missing()
      // Remove only this series; a snapshot may carry values for several other tasks.
      await db.query(
        `delete from ping_snapshots where values_json ? $1 and values_json-$1::text='{}'::jsonb`,
        [String(id)],
      )
      await db.query('update ping_snapshots set values_json=values_json-$1::text where values_json ? $1', [
        String(id),
      ])
      await db.query('delete from ping_tasks where id=$1', [id])
      return { detail: `task ${id}` }
    }),
  )
  route('PUT', path + '/order', 'session', (ctx) =>
    state.mutate(ctx, 'ping_reorder', async (db) => {
      const ids = validIds(ctx.body.ids, new Set(list(false).map((t) => t.id)))
      await db.query(
        `update ping_tasks p set sort_order=x.pos from unnest($1::bigint[]) with ordinality x(id,pos)
      where p.id=x.id and p.sort_order<>x.pos`,
        [ids],
      )
      return { detail: `${ids.length} tasks` }
    }),
  )
}
