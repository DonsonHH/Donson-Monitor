import {
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { request, ApiError, describe } from './api'
import type { LinkState, Machine, Snapshot, SiteInfo } from './types'

type Reading = Pick<Machine, 'uuid' | 'status' | 'last_seen' | 'latest'>
type Frame =
  (Snapshot & { type: 'snapshot' }) | { type: 'delta'; time: string; clients: (Machine | Reading)[] }
type View = {
  list: Machine[]
  roster: Machine[]
  settings: SiteInfo
  state: LinkState
  time: string
  error?: string
  ready: boolean
  frozen?: string
}
const blank: View = {
  list: [],
  roster: [],
  settings: { site_title: '', site_subtitle: '', site_description: '' },
  state: 'connecting',
  time: '',
  ready: false,
}

// A live frame changes only the machines it contains. Navigation observes the
// title, editors observe metadata, and individual readings update independently.
function createStream(onRevoked?: () => void) {
  const admin = Boolean(onRevoked)
  let current = blank
  const listeners = new Set<() => void>()
  let refresh = () => {}
  function set(change: Partial<View>) {
    current = { ...current, ...change }
    listeners.forEach((update) => update())
  }
  function accept(frame: Frame | Snapshot, state: LinkState) {
    if (!Array.isArray(frame.clients)) return false
    if ('type' in frame && frame.type === 'delta') {
      if (!current.ready) return false
      if (!frame.clients.length) {
        set({ time: frame.time, state, error: undefined })
        return true
      }
      const replacements = new Map(frame.clients.map((node) => [node.uuid, node]))
      const list = current.list.map((node) => {
        const patch = replacements.get(node.uuid)
        return patch ? { ...node, ...patch } : node
      })
      // Only editors and finders subscribe to the stable roster. A reading has no name.
      const roster = frame.clients.some((patch) => 'name' in patch) ? list : current.roster
      set({ state, time: frame.time, error: undefined, list, roster })
    } else {
      set({
        list: frame.clients,
        roster: frame.clients,
        time: frame.time,
        settings: frame.settings || blank.settings,
        state: frame.snapshot ? 'frozen' : state,
        ready: true,
        error: undefined,
        frozen: frame.snapshot,
      })
    }
    return true
  }
  function start() {
    let socket: WebSocket | undefined,
      pollTimer: number | undefined,
      retryTimer: number | undefined,
      watchdog: number | undefined
    let generation = 0,
      attempt = 0,
      lastActivity = 0,
      pending: AbortController | undefined,
      stopped = false
    const path = admin ? '/api/admin/overview' : '/api/public/bootstrap'
    function cancelPoll() {
      clearTimeout(pollTimer)
      pending?.abort()
      pending = undefined
    }
    function disconnect() {
      ++generation
      cancelPoll()
      clearTimeout(watchdog)
      clearTimeout(retryTimer)
      if (socket) {
        socket.onclose = null
        socket.onmessage = null
        socket.onerror = null
        socket.close()
        socket = undefined
      }
    }
    function notAuthorized() {
      disconnect()
      set({ ...blank, state: 'offline' })
      onRevoked?.()
    }
    async function poll(id: number) {
      if (pending || stopped || id !== generation || document.hidden) return
      const controller = new AbortController()
      pending = controller
      try {
        const response = await request<Snapshot>(path, { signal: controller.signal, timeout: 9000 })
        if (id !== generation || controller.signal.aborted) return
        accept(response, 'polling')
        if (response.snapshot) disconnect()
      } catch (error) {
        if (id !== generation || controller.signal.aborted) return
        if (admin && error instanceof ApiError && [401, 403].includes(error.status)) return notAuthorized()
        set({ state: 'offline', error: describe(error) })
      } finally {
        if (pending === controller) {
          pending = undefined
          pollTimer = window.setTimeout(() => void poll(id), 15000)
        }
      }
    }
    function connect() {
      disconnect()
      if (stopped || document.hidden || current.frozen) return
      if (!navigator.onLine) {
        set({ state: 'offline', error: '网络已断开' })
        return
      }
      const id = generation
      if (!current.ready) set({ state: 'connecting', error: undefined })
      const ws = new WebSocket(
        `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/api/${admin ? 'admin' : 'public'}/live`,
      )
      socket = ws
      let synced = false
      pollTimer = window.setTimeout(() => void poll(id), current.ready ? 900 : 1200)
      watchdog = window.setTimeout(() => ws.close(), 12000)
      ws.onmessage = (event) => {
        if (id !== generation || stopped) return
        try {
          const frame: Frame = JSON.parse(event.data)
          if (frame.type !== 'snapshot' && (!synced || frame.type !== 'delta')) return
          if (accept(frame, 'live')) {
            cancelPoll()
            synced = true
            attempt = 0
            clearTimeout(watchdog)
            // An idle viewer still receives a heartbeat every 15 seconds. A half-open
            // network path can otherwise leave stale readings marked live forever.
            watchdog = window.setTimeout(() => {
              if (id === generation && !stopped) {
                set({ state: 'offline' })
                connect()
              }
            }, 40000)
          }
        } catch {
          ws.close()
        }
      }
      ws.onclose = (event) => {
        if (id !== generation || stopped || document.hidden) return
        clearTimeout(watchdog)
        clearTimeout(pollTimer)
        if (admin && event.code === 4401) return notAuthorized()
        if (admin) window.dispatchEvent(new Event('session-check'))
        if (current.state !== 'polling') set({ state: 'offline' })
        void poll(id)
        const wait = Math.min(30000, 1500 * 2 ** Math.min(attempt++, 5)) + Math.random() * 500
        retryTimer = window.setTimeout(connect, wait)
      }
      ws.onerror = () => ws.close()
    }
    function onHide() {
      disconnect()
      if (!current.frozen) set({ state: 'offline', error: undefined })
    }
    function wake(event: PageTransitionEvent) {
      if (event.persisted) visible()
    }
    function visible() {
      if (document.hidden) onHide()
      else {
        attempt = 0
        connect()
      }
    }
    function activity(event: Event) {
      const now = Date.now()
      if (event.isTrusted && now - lastActivity > 25000 && socket?.readyState === WebSocket.OPEN) {
        socket.send('{"type":"active"}')
        lastActivity = now
      }
    }
    function reload() {
      if (current.frozen) void poll(generation)
      else if (socket?.readyState === WebSocket.OPEN) {
        attempt = 0
        set({ state: 'connecting' })
        connect()
      } else connect()
    }
    refresh = reload
    document.addEventListener('visibilitychange', visible)
    window.addEventListener('offline', onHide)
    window.addEventListener('online', visible)
    window.addEventListener('pageshow', wake)
    window.addEventListener('pagehide', onHide)
    window.addEventListener('pointerdown', activity)
    window.addEventListener('keydown', activity)
    connect()
    return () => {
      stopped = true
      disconnect()
      refresh = () => {}
      current = blank
      document.removeEventListener('visibilitychange', visible)
      window.removeEventListener('offline', onHide)
      window.removeEventListener('online', visible)
      window.removeEventListener('pageshow', wake)
      window.removeEventListener('pagehide', onHide)
      window.removeEventListener('pointerdown', activity)
      window.removeEventListener('keydown', activity)
    }
  }
  return {
    subscribe: (fn: () => void) => {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
    read: () => current,
    start,
    reload: () => refresh(),
  }
}
const Stream = createContext<ReturnType<typeof createStream> | null>(null)
export function StreamProvider({ children, onRevoked }: { onRevoked?: () => void; children: ReactNode }) {
  const source = useMemo(() => createStream(onRevoked), [onRevoked])
  // Open the data channel before controls begin their passive rendering work.
  useLayoutEffect(() => source.start(), [source])
  return <Stream.Provider value={source}>{children}</Stream.Provider>
}
export function useStream<T = View>(select: (v: View) => T = (v) => v as T) {
  const source = useContext(Stream)!
  return useSyncExternalStore(source.subscribe, () => select(source.read()))
}
export function useReload() {
  return useContext(Stream)!.reload
}
export function useIsSmall() {
  return useSyncExternalStore(listen, () => small.matches)
}
const small = matchMedia('(max-width: 800px)')
function listen(fn: () => void) {
  small.addEventListener('change', fn)
  return () => small.removeEventListener('change', fn)
}
