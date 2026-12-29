import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'

export const OnRevoked = createContext<(() => void) | undefined>(undefined)
export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message)
  }
}
export const describe = (error: unknown) =>
  error instanceof ApiError
    ? error.message
    : error instanceof Error && error.name === 'TimeoutError'
      ? '请求超时，请重试'
      : '暂时无法连接服务器'
export async function request<T>(
  path: string,
  options: {
    method?: string
    data?: unknown
    csrf?: string
    signal?: AbortSignal
    timeout?: number
    onRevoked?: () => void
  } = {},
): Promise<T> {
  if (!path.startsWith('/api/')) throw Error('API path required')
  const { method = 'GET', data, csrf, signal, timeout = 15000 } = options
  const end = AbortSignal.timeout(timeout)
  const response = await fetch(path, {
    method,
    cache: 'no-store',
    credentials: 'same-origin',
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, end]) : end,
    headers: {
      Accept: 'application/json',
      ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
    },
    body: data === undefined ? undefined : JSON.stringify(data),
  })
  if (response.headers.get('X-Monitor-Mode') === 'preview') document.documentElement.dataset.preview = 'true'
  const value = await response.json().catch(() => null)
  if (!response.ok || value === null) {
    const code = value?.error || 'unavailable'
    // A late response belongs to the session that sent it. The live stream
    // handles its own fallback poll after checking the connection generation.
    if (
      !signal?.aborted &&
      path.startsWith('/api/admin/') &&
      ((response.status === 401 && code !== 'invalid_credentials') || code === 'csrf_invalid')
    )
      options.onRevoked?.()
    const message =
      typeof value?.message === 'string' && !/^[a-z_]+$/.test(value.message)
        ? value.message
        : response.status === 401
          ? '请重新登录'
          : response.status === 429
            ? '操作过于频繁，请稍后重试'
            : response.status === 404
              ? '记录已移除或不可见'
              : response.status === 409
                ? '记录已更新，请重新载入'
                : '操作未完成，请重试'
    throw new ApiError(response.status, code, message)
  }
  return value as T
}
interface Resource<T> {
  path: string
  value?: T
  error?: string
  pending: boolean
}
export function useResource<T>(path: string | null, refreshMs = 0) {
  const onRevoked = useContext(OnRevoked)
  const [current, set] = useState<Resource<T>>()
  const [revision, update] = useState(0)
  const refresh = useCallback(() => update((r) => r + 1), [])
  const version = useRef(0)
  useEffect(() => {
    if (!path) {
      set(undefined)
      return
    }
    let controller: AbortController | undefined, timer: number | undefined
    function stop() {
      ++version.current
      controller?.abort()
      clearTimeout(timer)
    }
    async function load() {
      stop()
      if (!path || document.hidden) return
      controller = new AbortController()
      const id = version.current
      set((last) => ({ path, pending: true, value: last?.path === path ? last.value : undefined }))
      try {
        const value = await request<T>(path, { signal: controller.signal, onRevoked })
        if (id === version.current) set({ path, value, pending: false })
      } catch (e) {
        if (id === version.current)
          set((prev) => ({
            path,
            error: describe(e),
            pending: false,
            value:
              prev?.path === path && !(e instanceof ApiError && [401, 403, 404].includes(e.status))
                ? prev.value
                : undefined,
          }))
      }
      if (id !== version.current) return
      if (refreshMs && !document.hidden) timer = window.setTimeout(load, refreshMs)
      // Once a one-shot request settles, returning to the tab must not
      // replace the editor's starting state or refetch a completed page.
      if (!refreshMs) document.removeEventListener('visibilitychange', visible)
    }
    function visible() {
      if (document.hidden) stop()
      else void load()
    }
    document.addEventListener('visibilitychange', visible)
    visible()
    return () => {
      stop()
      document.removeEventListener('visibilitychange', visible)
    }
  }, [path, revision, refreshMs, onRevoked])
  return { ...(current?.path === path ? current : { pending: !!path }), refresh } as Partial<Resource<T>> & {
    refresh: () => void
  }
}
