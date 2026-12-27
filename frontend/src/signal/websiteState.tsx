import { useEffect, useMemo, useState, useRef } from 'react'
import { AlertTriangle, Check, Radio } from 'lucide-react'

export interface ProbeState {
  probe_priority?: boolean
  probe_expires_at?: string | null
  fallback_check?: { checked_at: string; ok: boolean; latency_ms: number | null } | null
  last_effective_reason?: string | null
  status: 'up' | 'down' | 'pending' | 'paused'
  last_latency_ms?: number | null
}

export function awaitingProbe(s: ProbeState) {
  return s.probe_priority === true && s.status === 'pending' && s.last_effective_reason === 'probe_expired'
}
export function websiteLabel(s: ProbeState) {
  return awaitingProbe(s)
    ? '等待复核'
    : ({ up: '正常', down: '故障', pending: '等待', paused: '暂停' } as const)[s.status]
}

// Expire the displayed sample even if WebSocket updates are delayed or the page has been backgrounded.
export function useProbeFreshness<T extends ProbeState>(items: T[], readFresh: () => void) {
  const request = useRef(readFresh)
  useEffect(() => {
    request.current = readFresh
  }, [readFresh])
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const start = Date.now()
    const expiries = items
      .filter((s) => s.probe_priority && s.probe_expires_at && s.status !== 'paused')
      .map((s) => Date.parse(s.probe_expires_at!))
      .filter((t) => t > start)
    const refresh = () => {
      if (document.hidden) return
      setNow(Date.now())
      if (items.some((s) => s.probe_priority)) request.current()
    }
    const nearest = Math.min(...expiries) - start
    const prefetch =
      nearest > 4000 && Number.isFinite(nearest)
        ? window.setTimeout(() => {
            if (!document.hidden) request.current()
          }, nearest - 3000)
        : undefined
    const timer = expiries.length
      ? window.setTimeout(refresh, Math.max(1, Math.min(...expiries) - start + 20))
      : undefined
    document.addEventListener('visibilitychange', refresh)
    return () => {
      if (timer !== undefined) clearTimeout(timer)
      if (prefetch !== undefined) clearTimeout(prefetch)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [items, now])
  return useMemo(() => {
    const t = Math.max(now, Date.now())
    return items.map((s) =>
      s.probe_priority && s.status !== 'paused' && (!s.probe_expires_at || Date.parse(s.probe_expires_at) <= t)
        ? {
            ...s,
            status: 'pending' as const,
            last_effective_reason: 'probe_expired',
            last_latency_ms: null,
            last_status_code: null,
            last_raw_status_code: null,
          }
        : s,
    )
  }, [items, now])
}

export function FallbackStatus({ site, compact = false }: { site: ProbeState; compact?: boolean }) {
  if (!site.probe_priority || site.status === 'paused') return null
  const last = site.fallback_check
  const text = last ? (last.ok ? '备用检查正常' : '备用检查异常') : '暂无备用检查'
  const time = last
    ? new Date(last.checked_at).toLocaleString('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      })
    : ''
  if (compact && (!last || last.ok)) return null
  return (
    <span
      aria-label={last ? text + ' · ' + time : text}
      className={'sig-fallback' + (last && !last.ok ? ' sig-fallback-alert' : '') + (compact ? ' compact' : '')}
      title={last ? '上次 本地备用检查 · ' + time : undefined}
    >
      {last ? last.ok ? <Check aria-hidden /> : <AlertTriangle aria-hidden /> : <Radio aria-hidden />}
      <span>{text}</span>
      {!compact && last && <time dateTime={last.checked_at}>{time}</time>}
    </span>
  )
}
