export const scanSeconds = 15
const maintenanceMs = 120000
export class MaintenanceDeferred extends Error {}

// A long scan may straddle an alert deadline. Run maintenance at the next
// opportunity without advancing the deadline on skipped or overlapping ticks.
export function scheduleChecks(checks, clock = () => performance.now()) {
  let next = clock() + maintenanceMs
  let running
  return () => {
    if (running) return running
    const now = clock()
    const checksOnly = now < next
    running = Promise.resolve()
      .then(() => checks.tick({ checksOnly }))
      .catch((error) => {
        // A partial run might already have counted alerts. Keep its cadence.
        console.error('Monitor maintenance failed')
        return !(error instanceof MaintenanceDeferred)
      })
      .then((started) => {
        // A skipped run must not consume the maintenance deadline.
        if (!checksOnly && started !== false) next = now + maintenanceMs
      })
      .finally(() => {
        running = null
      })
    return running
  }
}
