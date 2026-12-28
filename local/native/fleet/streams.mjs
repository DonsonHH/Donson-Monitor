import { problem } from '../http.mjs'
import { authenticate, verifyAgent, rate } from './protocol.mjs'
import { policy } from './tasks.mjs'
import { ingest } from './storage.mjs'

// Slow clients reconnect to a fresh snapshot instead of growing an unbounded queue.
function send(ws, text) {
  if (ws.readyState !== ws.OPEN) return
  if (ws.bufferedAmount > 512 * 1024) return ws.close(1013, 'Slow reader')
  ws.send(text)
}

function subscribers(s, state, refreshPolicies) {
  const viewers = new Map(),
    changed = new Map(),
    lastStatus = new Map()
  let timer,
    flushing,
    stopping = false,
    wasActive = false,
    lastHeartbeat = 0
  const activeCount = () => {
    let count = 0
    const now = Date.now()
    for (const viewer of viewers.values()) if (viewer.until > now) count++
    return count
  }
  function activityChanged() {
    const active = activeCount() > 0
    if (active === wasActive) return
    wasActive = active
    if (!active) state.allowIdle()
    refreshPolicies(active)
  }
  function remove(ws, code) {
    if (!viewers.delete(ws)) return
    if (code) ws.close(code)
    if (!stopping) activityChanged()
  }
  async function validate(ws, viewer) {
    if (!viewer.user) return
    try {
      if (await s.identity.revalidate(viewer.user)) return
    } catch {
      /* A failed authorization check must not expose another frame. */
    }
    remove(ws, 4401)
  }
  async function flush() {
    // Recheck private viewers first. Project data only after awaiting auth, so a
    // concurrent hide/revoke cannot leave an older snapshot waiting to be sent.
    const open = [...viewers]
    await Promise.all(open.map(([ws, v]) => validate(ws, v)))
    if (stopping) return
    const heartbeat = Date.now() - lastHeartbeat >= 15_000
    const changes = [...changed]
    changed.clear()
    const frames = new Map()
    for (const [ws, v] of open) {
      if (!viewers.has(ws)) continue
      const type = v.snapshot ? 'snapshot' : 'delta',
        admin = Boolean(v.user)
      const key = type + admin
      let text = frames.get(key)
      if (!text) {
        const data = v.snapshot
          ? state.bootstrap(admin)
          : {
              time: new Date().toISOString(),
              clients: changes.map(([id, full]) => state.row(id, admin, !full)).filter(Boolean),
            }
        // A private report must not reveal its timing through an empty public delta.
        if (!v.snapshot && !data.clients.length && !heartbeat) continue
        text = JSON.stringify({ type, ...data })
        frames.set(key, text)
      }
      v.snapshot = false
      send(ws, text)
    }
    if (heartbeat) lastHeartbeat = Date.now()
  }
  function schedule() {
    if (!viewers.size || stopping || timer || flushing) return
    timer = setTimeout(() => {
      timer = null
      flushing = flush()
        .catch(() => {
          for (const ws of viewers.keys()) remove(ws, 1011)
        })
        .finally(() => {
          flushing = null
          if (changed.size || [...viewers.values()].some((v) => v.snapshot)) schedule()
        })
    }, 70)
    timer.unref()
  }
  function snapshot() {
    lastStatus.clear()
    for (const [id, node] of state.roster) lastStatus.set(id, state.statusOf(node))
    for (const viewer of viewers.values()) viewer.snapshot = true
    schedule()
  }
  function update(uuid, full = false) {
    const node = state.roster.get(uuid)
    if (!node) return
    lastStatus.set(uuid, state.statusOf(node))
    if (viewers.size) {
      // A later reading in the same flush must not discard an earlier metadata change.
      changed.set(uuid, full || changed.get(uuid) || false)
      schedule()
    }
  }
  function revoke(uuid, actor) {
    for (const [ws, v] of viewers)
      if (v.user && (!uuid || uuid === v.user.uuid) && (!actor || v.user === actor)) remove(ws, 4401)
  }
  const pulse = setInterval(() => {
    if (!viewers.size) return
    activityChanged()
    for (const [uuid, node] of state.roster) {
      if (lastStatus.get(uuid) !== state.statusOf(node)) update(uuid)
    }
    if (Date.now() - lastHeartbeat >= 15_000) schedule()
  }, 2000)
  pulse.unref()
  function available(ip) {
    let same = 0
    for (const v of viewers.values()) if (v.ip === ip) same++
    return same < 8 && viewers.size < 128
  }
  for (const admin of [false, true]) {
    s.api.socket(`/api/${admin ? 'admin' : 'public'}/live`, admin ? 'session' : 'public', (ctx) => {
      if (!available(ctx.ip)) throw problem(429, 'viewer_limit', '实时连接数已达上限')
      return (ws) => {
        if (stopping || !available(ctx.ip)) return ws.close(1013)
        const v = {
          user: admin ? ctx.user : null,
          ip: ctx.ip,
          until: Date.now() + state.cfg.viewerSec * 1000,
          snapshot: true,
        }
        viewers.set(ws, v)
        ws.once('close', () => remove(ws))
        ws.on('message', (raw, binary) => {
          if (binary || raw.length > 128 || !s.limit('activity:' + ctx.ip, 120, 60_000))
            return remove(ws, 1008)
          try {
            if (JSON.parse(raw).type !== 'active') return remove(ws, 1008)
          } catch {
            return remove(ws, 1008)
          }
          v.until = Date.now() + state.cfg.viewerSec * 1000
          activityChanged()
        })
        if (viewers.size === 1) snapshot()
        else schedule()
        activityChanged()
      }
    })
  }
  return {
    activeCount,
    snapshot,
    update,
    revoke,
    count: () => viewers.size,
    async close() {
      stopping = true
      clearInterval(pulse)
      clearTimeout(timer)
      for (const ws of viewers.keys()) remove(ws, 1001)
      await flushing
    },
  }
}

export function streams(s, state) {
  const agents = new Map()
  let closing = false
  function disconnect(uuid, code = 1008) {
    const agent = agents.get(uuid)
    if (!agent) return
    agents.delete(uuid)
    agent.ws.close(code)
  }
  function sendPolicy(entry, reportNow = false) {
    const { actor, ws } = entry
    const uuid = actor.uuid
    if (closing || agents.get(uuid) !== entry) return
    state.queue
      .write(uuid, async () => {
        if (agents.get(uuid) !== entry) return
        await verifyAgent(s.pool, actor)
        const message = await policy(s, state, uuid, reportNow)
        if (agents.get(uuid) === entry) send(ws, JSON.stringify(message))
      })
      .catch((error) => {
        if (agents.get(uuid) === entry) disconnect(uuid, error.status === 401 ? 1008 : 1011)
      })
  }
  function refreshPolicies(reportNow = false) {
    for (const agent of agents.values()) sendPolicy(agent, reportNow)
  }
  const viewers = subscribers(s, state, refreshPolicies)
  async function report(actor, body, entry) {
    const received = Date.now()
    return state.queue.write(actor.uuid, async () => {
      if (entry && agents.get(actor.uuid) !== entry) throw problem(409, 'stale_socket')
      const previous = state.roster.get(actor.uuid)?.region
      const result = await ingest(s, state, actor, body, received)
      if (state.roster.get(actor.uuid)?.region !== previous) refreshPolicies()
      viewers.update(actor.uuid, result.metadataChanged)
      return result.response
    })
  }
  s.api.route('POST', '/api/clients/register', 'agent', () => {
    throw problem(410, 'enrollment_removed', '请先在管理页添加节点')
  })
  s.api.route('GET', '/api/clients/policy', 'agent', async (ctx) => {
    const actor = await authenticate(s, ctx)
    rate(s, 'policy:' + actor.uuid, 60, ctx)
    return state.queue.write(actor.uuid, async () => {
      await verifyAgent(s.pool, actor)
      return policy(s, state, actor.uuid)
    })
  })
  s.api.route('POST', '/api/clients/report', 'agent', async (ctx) =>
    report(await authenticate(s, ctx), ctx.body),
  )
  s.api.socket('/api/clients/report', 'agent', async (ctx) => {
    const actor = await authenticate(s, ctx)
    const { uuid } = actor
    rate(s, 'connect:' + uuid, 30, ctx)
    return (ws) => {
      if (closing) return ws.close(1001)
      disconnect(uuid)
      const entry = { actor, ws, pending: 0 }
      agents.set(uuid, entry)
      ws.once('close', () => {
        if (agents.get(uuid) === entry) agents.delete(uuid)
      })
      ws.on('message', (raw, binary) => {
        if (agents.get(uuid) !== entry) return
        if (binary || entry.pending >= 4) return disconnect(uuid)
        let body
        try {
          body = JSON.parse(raw)
        } catch {
          return disconnect(uuid)
        }
        entry.pending++
        report(actor, body, entry)
          .then(() => {
            if (agents.get(uuid) === entry) send(ws, JSON.stringify({ type: 'ack', timestamp: Date.now() }))
          })
          .catch((error) => {
            if (agents.get(uuid) === entry) disconnect(uuid, error.status && error.status < 500 ? 1008 : 1011)
          })
          .finally(() => {
            entry.pending--
          })
      })
      sendPolicy(entry)
    }
  })
  return {
    viewers,
    refreshPolicies,
    disconnect,
    agentCount: () => agents.size,
    async close() {
      closing = true
      for (const uuid of agents.keys()) disconnect(uuid, 1001)
      await viewers.close()
      await state.queue.drain()
    },
  }
}
