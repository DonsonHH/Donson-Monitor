// A committed edit is durable even if rebuilding the live projection fails.
// Coalesce bursts, retry the latest database state and never replay a write.
export function policyRefresh(services) {
  let running,
    timer,
    dirty = false,
    closed = false,
    delay = 1000
  async function apply() {
    while (dirty && !closed) {
      dirty = false
      try {
        await services.fleet?.invalidate?.()
        delay = 1000
      } catch {
        dirty = true
        if (!closed) {
          console.error('Live policy refresh deferred')
          timer = setTimeout(start, delay)
          timer.unref()
          delay = Math.min(delay * 2, 30000)
        }
        break
      }
    }
  }
  function start() {
    if (closed || running) return running
    clearTimeout(timer)
    timer = undefined
    running = apply().finally(() => {
      running = null
      // A commit can arrive after the last read, before this cleanup runs.
      if (dirty && !timer) return start()
    })
    return running
  }
  return {
    async refresh() {
      if (closed) return
      dirty = true
      // Normally the next request immediately sees the updated projection.
      // Do not hold the HTTP acknowledgement through a stalled refresh.
      let timeout
      const grace = new Promise((resolve) => {
        timeout = setTimeout(resolve, 300)
      })
      try {
        await Promise.race([start(), grace])
      } finally {
        clearTimeout(timeout)
      }
    },
    async close() {
      closed = true
      clearTimeout(timer)
      await running
    },
  }
}
