export type ProbeUpdate = {
  url?: string | null
  enabled?: boolean
  agent_probe_mode?: string
  agent_probe_status_enabled?: boolean
  probe_priority?: boolean
  probe_expires_at?: string | null
  fallback_check?: unknown
}
export function mergeWebsite<T extends ProbeUpdate>(previous: T | undefined, update: Partial<T>): T {
  const next = { ...previous, ...update } as T
  // Full admin RPCs include the mode and the target. Visibility-only events are patches.
  const full = Object.hasOwn(update, 'agent_probe_mode') && Object.hasOwn(update, 'url')
  if (
    next.enabled === false ||
    next.agent_probe_mode === 'off' ||
    next.agent_probe_status_enabled === false ||
    (full && update.probe_priority !== true) ||
    (update.url !== undefined && previous && previous.url !== update.url && !update.probe_priority)
  ) {
    delete next.probe_priority
    delete next.probe_expires_at
    delete next.fallback_check
  }
  return next
}

// Batch simultaneous timers, visibility events and pushes. A push during a fetch gets one trailing fetch.
export function coalesceWebsiteReads(load: () => Promise<void>) {
  let inFlight: Promise<void> | undefined
  let requested = false
  let closed = false
  let pending: ReturnType<typeof setTimeout> | undefined
  const flush = () => {
    if (closed || inFlight) return
    requested = false
    inFlight = load().finally(() => {
      inFlight = undefined
      if (requested && !closed) request()
    })
  }
  function request() {
    if (closed) return
    requested = true
    if (pending === undefined && !inFlight)
      pending = setTimeout(() => {
        pending = undefined
        flush()
      }, 60)
  }
  return {
    request,
    close() {
      closed = true
      clearTimeout(pending)
    },
  }
}
