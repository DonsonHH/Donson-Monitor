import { useId, useMemo, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { date, num, valid } from './format'
import { Empty } from './ui'

export type Point = { time: string; y: number | null; other?: number | null; note?: string }
export type Line = { name: string; color: string; format: (v: number | null | undefined) => string }
const xMax = 720,
  yMax = 154
function nice(n: number) {
  if (!n || n <= 0) return 1
  const unit = 10 ** Math.floor(Math.log10(n))
  return ([1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find((t) => t * unit >= n) || 10) * unit
}
function geometry(points: Point[], until: number, hours: number, ceiling?: number) {
  const start = until - hours * 3600000
  const actual = points
    .map((p) => ({ ...p, at: Date.parse(p.time) }))
    .filter((p) => p.at >= start && p.at <= until)
  const readings = actual.flatMap((p) => [p.y, p.other]).filter(valid)
  const low = Math.min(0, ...readings)
  const high = Math.max(ceiling ?? 0, ...readings)
  const min = low < 0 ? -nice(-low) : 0
  const max = high === 0 && min < 0 ? 0 : nice(high)
  const xp = (time: number) => (xMax * (time - start)) / (until - start)
  const yp = (n: number) => ((max - n) / (max - min)) * yMax
  const zero = yp(0).toFixed(2)
  const intervals = actual
    .slice(1)
    .map((p, i) => p.at - actual[i].at)
    .filter((n) => n > 0)
    .sort((a, b) => a - b)
  const gap = Math.min(3600000, Math.max(120000, (intervals[Math.floor(intervals.length / 2)] || 0) * 2.6))
  function line(key: 'y' | 'other') {
    const runs: string[][] = []
    let prev = 0
    for (const p of actual) {
      const n = p[key]
      if (!valid(n)) {
        prev = 0
        continue
      }
      if (!prev || p.at - prev > gap) runs.push([])
      runs.at(-1)!.push(`${xp(p.at).toFixed(2)},${yp(n).toFixed(2)}`)
      prev = p.at
    }
    return runs.map((run) => ({
      stroke: 'M' + run.join(' L'),
      area: `M${run[0].split(',')[0]},${zero} L${run.join(' L')} L${run.at(-1)!.split(',')[0]},${zero}Z`,
      single: run.length === 1 ? run[0].split(',') : null,
    }))
  }
  return { min, max, start, actual, xp, yp, first: line('y'), second: line('other') }
}
export function Plot({
  points,
  lines,
  hours,
  until,
  ceiling,
  label,
}: {
  points: Point[]
  lines: [Line, Line?]
  hours: number
  until: number
  ceiling?: number
  label: string
}) {
  const id = useId().replace(/[^a-z0-9_-]/gi, '')
  const [hover, setHover] = useState<number | null>(null)
  const { actual, min, max, start, xp, yp, first, second } = useMemo(
    () => geometry(points, until, hours, ceiling),
    [points, until, hours, ceiling],
  )
  const index = hover === null ? null : Math.min(hover, actual.length - 1)
  const cursor = index === null ? null : actual[index]
  if (!actual.length || (!first.length && !second.length)) return <Empty title="这段时间没有采样" />
  const left = cursor ? (100 * xp(cursor.at)) / xMax : 0
  function point(e: PointerEvent<HTMLDivElement>) {
    const box = e.currentTarget.getBoundingClientRect(),
      at = start + ((until - start) * (e.clientX - box.left)) / box.width
    let low = 0,
      high = actual.length - 1
    while (low < high) {
      const mid = (low + high) >> 1
      if (actual[mid].at < at) low = mid + 1
      else high = mid
    }
    setHover(low > 0 && Math.abs(actual[low - 1].at - at) < Math.abs(actual[low].at - at) ? low - 1 : low)
  }
  function key(e: KeyboardEvent) {
    if (e.key === 'Escape') return setHover(null)
    if (['Home', 'End', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
      e.preventDefault()
      const last = actual.length - 1
      setHover(
        e.key === 'Home'
          ? 0
          : e.key === 'End'
            ? last
            : Math.max(0, Math.min(last, (hover ?? last) + (e.key === 'ArrowRight' ? 1 : -1))),
      )
    }
  }
  return (
    <div className="plot" aria-label={label}>
      <div
        className="plot-frame"
        tabIndex={0}
        role="group"
        aria-label={`${label}，${actual.length} 个采样点，可用左右方向键查看`}
        onKeyDown={key}
        onFocus={() => setHover(actual.length - 1)}
        onBlur={() => setHover(null)}
        onPointerMove={point}
        onPointerDown={point}
        onPointerLeave={() => setHover(null)}
      >
        {[min, (min + max) / 2, max].map((v) => (
          <div className="grid-line" aria-hidden key={v} style={{ top: (100 * yp(v)) / yMax + '%' }}>
            <span>{v === 0 ? '0' : lines[0].format(v)}</span>
          </div>
        ))}
        <svg preserveAspectRatio="none" viewBox={`0 0 ${xMax} ${yMax}`} aria-hidden>
          {lines.map(
            (line, n) =>
              line && (
                <g key={line.name}>
                  <defs>
                    <linearGradient id={id + n} x1="0" x2="0" y1="0" y2="1">
                      <stop offset="0" stopColor={line.color} stopOpacity=".22" />
                      <stop offset="1" stopColor={line.color} stopOpacity=".015" />
                    </linearGradient>
                  </defs>
                  {(n === 0 ? first : second).map(({ area, stroke, single }, i) =>
                    single ? (
                      <circle key={i} cx={single[0]} cy={single[1]} r={3} fill={line.color} />
                    ) : (
                      <g key={i}>
                        <path d={area} fill={`url(#${id + n})`} />
                        <path
                          d={stroke}
                          fill="none"
                          stroke={line.color}
                          strokeWidth="2.1"
                          strokeLinejoin="round"
                          strokeLinecap="round"
                          vectorEffect="non-scaling-stroke"
                        />
                      </g>
                    ),
                  )}
                </g>
              ),
          )}
        </svg>
        {cursor && (
          <div className="tracker" style={{ left: left + '%' }}>
            {lines.map((l, n) => {
              const v = n ? cursor.other : cursor.y
              return l && valid(v) ? (
                <i key={n} style={{ top: (yp(v) / yMax) * 100 + '%', background: l.color }} />
              ) : null
            })}
          </div>
        )}
        {cursor && (
          <div
            role="status"
            className="plot-tip"
            style={{ left: `clamp(0px, ${left}% - 75px, 100% - 150px)` }}
          >
            <time>{date(cursor.time, 'stamp')}</time>
            {lines.map(
              (l, n) =>
                l && (
                  <div key={n}>
                    <span>{l.name}</span>
                    <b>{l.format(n ? cursor.other : cursor.y)}</b>
                  </div>
                ),
            )}
            {cursor.note && <small>{cursor.note}</small>}
          </div>
        )}
        <div className="time-axis" aria-hidden>
          {[0, 0.25, 0.5, 0.75, 1].map((n) => (
            <span key={n}>{date(start + (until - start) * n, hours > 24 ? 'stamp' : 'short')}</span>
          ))}
        </div>
      </div>
    </div>
  )
}
export const metricBlue = 'var(--blue-line)',
  metricTeal = 'var(--teal-line)'
export const decimal = (value: number | null | undefined) => num(value, 2)
