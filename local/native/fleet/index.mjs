import { transaction } from '../transaction.mjs'
import { capacity } from './capacity.mjs'
import { mountPing } from './ping.mjs'
import { mountNodes } from './nodes.mjs'
import { mountHistory } from './history.mjs'
import { streams } from './streams.mjs'
import { project, readSettings, readRoster } from './projection.mjs'
import { policyGrace, readTasks } from './tasks.mjs'
import { deliveries } from './delivery.mjs'

export function createFleet(s) {
  const state = {
    roster: new Map(),
    tasks: new Map(),
    cfg: null,
    started: Date.now(),
    queue: deliveries(),
    capacity: capacity(s.pool),
  }
  const maxAge = () => policyGrace(state.cfg, false)
  const ready = () => Date.now() - state.started >= maxAge()
  function isOnline(uuid) {
    const node = state.roster.get(uuid)
    return Boolean(!s.snapshot && node?.seen && Date.now() < (node.expires ?? node.seen + maxAge()))
  }
  function allowIdle() {
    for (const node of state.roster.values())
      if (isOnline(node.uuid)) node.expires = Math.max(node.expires || 0, node.seen + maxAge())
  }
  function row(uuid, admin, readingsOnly = false) {
    const node = state.roster.get(uuid)
    return node ? project(node, admin, statusOf(node), readingsOnly) : null
  }
  function statusOf(node) {
    if (s.snapshot || !node.seen) return 'unknown'
    if (isOnline(node.uuid)) return 'online'
    return node.expires || ready() ? 'offline' : 'syncing'
  }
  function bootstrap(admin = false) {
    const clients = []
    for (const node of state.roster.values()) {
      const row = project(node, admin, statusOf(node))
      if (row) clients.push(row)
    }
    return {
      time: new Date().toISOString(),
      settings: state.cfg.site,
      clients,
      ...(s.snapshot ? { snapshot: s.snapshot } : {}),
    }
  }
  mountHistory(
    s,
    (id, admin) => state.roster.has(id) && (admin || !state.roster.get(id).hidden),
    () => state.cfg.pingSec,
  )
  s.api.route('GET', '/api/public/bootstrap', 'public', () => bootstrap())
  s.api.route('GET', '/api/admin/overview', 'session', () => bootstrap(true))
  Object.assign(state, { row, statusOf, bootstrap, allowIdle })
  const live = streams(s, state)
  state.viewers = live.viewers
  async function load(db) {
    const roster = await readRoster(db)
    const cfg = await readSettings(db)
    const tasks = await readTasks(db)
    return { roster, cfg, tasks }
  }
  function replace(next, effect = {}) {
    const active = live.viewers.activeCount() > 0
    const interval = active ? 'activeSec' : 'idleSec'
    const changed = next.cfg[interval] !== state.cfg[interval]
    const slower = next.cfg[interval] > state.cfg[interval]
    const now = Date.now()
    // A settings edit must not replace unsaved fast samples with the older
    // historical row. Explicit clear operations are the only exception.
    for (const [uuid, node] of next.roster) {
      const previous = state.roster.get(uuid)
      if (!previous) continue
      if (previous.seen >= node.seen || previous.expires) {
        node.seen = previous.seen
        node.expires = previous.expires
        // Evaluate expiry under the previous policy. Only a still-live node
        // gets time for the newly scheduled report, including HTTP pollers.
        if (previous.seen && (slower || next.cfg.idleSec !== state.cfg.idleSec)) {
          node.expires ??= node.seen + maxAge()
          if (slower && node.expires > now)
            node.expires = Math.max(node.expires, now + policyGrace(next.cfg, active))
        }
      }
      if (
        effect.clear !== uuid &&
        previous.latest &&
        (!node.latest || previous.latest.time >= node.latest.time)
      )
        node.latest = previous.latest
    }
    if (effect.disconnect) live.disconnect(effect.disconnect)
    for (const uuid of state.roster.keys()) if (!next.roster.has(uuid)) live.disconnect(uuid)
    Object.assign(state, next)
    live.viewers.snapshot()
    live.refreshPolicies(active && changed)
  }
  const invalidate = () =>
    state.queue.exclusive(async () => {
      const next = await load(s.pool)
      await state.capacity.refresh(next.cfg, true)
      replace(next)
    })
  state.mutate = (ctx, action, work) =>
    state.queue.exclusive(async () => {
      const { next, effect } = await transaction(s.pool, async (db) => {
        const effect = await work(db)
        await s.audit(ctx, action, effect?.detail ?? ctx.params.uuid ?? '', db)
        return { next: await load(db), effect }
      })
      replace(next, effect)
      if (effect?.clear || effect?.disconnect) await state.capacity.refresh(state.cfg, true)
      return effect?.response?.() ?? { ok: true }
    })
  mountNodes(s, state)
  mountPing(s, state)
  return {
    bootstrap,
    isOnline,
    ready,
    invalidate,
    revoke: live.viewers.revoke,
    async start() {
      ;[state.roster, state.cfg, state.tasks] = await Promise.all([
        readRoster(s.pool),
        readSettings(s.pool),
        readTasks(s.pool),
      ])
      await state.capacity.refresh(state.cfg, true)
      state.started = Date.now()
    },
    online() {
      return new Map([...state.roster.values()].filter((n) => n.seen).map((n) => [n.uuid, n.seen]))
    },
    status() {
      return {
        nodes: state.roster.size,
        online: [...state.roster.keys()].filter(isOnline).length,
        agents: live.agentCount(),
        viewers: live.viewers.count(),
        activeViewers: live.viewers.activeCount(),
        history: state.capacity.status(state.cfg),
      }
    },
    close: live.close,
  }
}
