import { notifications } from './alerts.mjs'
import { maintenance } from './maintenance.mjs'
import { alertRoutes } from './rules.mjs'
import { pinnedPolicy, websiteRoutes } from './websites.mjs'
import { tasks, report } from './observations.mjs'
import { directChecks } from './direct.mjs'
export function createChecks(s, io = {}) {
  const priority = pinnedPolicy(s.websitePolicy)
  const closing = new AbortController()
  const direct = directChecks(s, priority, io, closing.signal)
  const alarms = notifications(s, priority, io, closing.signal)
  const jobs = maintenance(s, io, closing.signal, direct, alarms)
  websiteRoutes(s, priority, direct.run)
  alertRoutes(s, alarms.sendTest)
  return {
    ipChanged: alarms.ipChanged,
    tick: jobs.tick,
    status: jobs.status,
    tasks: (uuid) => tasks(s.pool, uuid),
    report: (uuid, items, measuredAt) => report(s, priority, uuid, items, measuredAt, direct.confirm),
    async close() {
      closing.abort()
      await Promise.all([direct.drain(), jobs.drain()])
    },
  }
}
