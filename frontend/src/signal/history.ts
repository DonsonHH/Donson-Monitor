import type { LiveRecord } from '../types'
export type Point = LiveRecord & { time: string }
export async function historyWindow(
  uuid: string,
  hours: number,
  hidden: boolean,
  signal: AbortSignal,
  asOf?: string,
) {
  const end = asOf ? Date.parse(asOf) : Date.now(),
    start = end - hours * 3600000
  const q = new URLSearchParams({
    uuid,
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(),
    limit: '500',
  })
  if (hidden) q.set('include_hidden', '1')
  const items: Point[] = []
  let truncated = true
  let cursor = new Date(end).toISOString()
  for (let page = 0; page < 12; page++) {
    q.set('cursor', cursor)
    const r = await fetch('/api/records/load?' + q, { signal })
    if (!r.ok) throw Error('History unavailable')
    const result = await r.json()
    if (!Array.isArray(result.data)) throw Error('Invalid history')
    items.push(...result.data)
    if (!result.has_more) {
      truncated = false
      break
    }
    if (!(Date.parse(result.next_cursor) < Date.parse(cursor))) throw Error('Invalid cursor')
    cursor = result.next_cursor
  }
  return { items: items.sort((a, b) => Date.parse(a.time) - Date.parse(b.time)), start, end, truncated }
}
export function historySegments(points: Point[], values: (number | null)[], start: number, end: number) {
  const times = points.map((p) => Date.parse(p.time))
  const intervals = times
    .slice(1)
    .map((t, i) => t - times[i])
    .filter((n) => n > 0)
    .sort((a, b) => a - b)
  const typical = intervals[Math.floor(intervals.length / 2)] ?? 0
  const chunks: number[][][] = []
  let current: number[][] = []
  for (const [i, v] of values.entries()) {
    if (v == null || !Number.isFinite(v) || !Number.isFinite(times[i])) {
      current = []
      continue
    }
    if (i && times[i] - times[i - 1] > Math.max(typical * 2.5, 10000)) current = []
    if (!current.length) chunks.push(current)
    current.push([
      Math.max(0, Math.min(1000, ((times[i] - start) / (end - start)) * 1000)),
      200 - 2 * Math.min(100, Math.max(0, v)),
    ])
  }
  return chunks
}
