import { useMemo, useState } from 'react'
import { useParams } from 'react-router-dom'
import { ExternalLink } from 'lucide-react'
import { GlassButton } from '@/components/liquid-glass'
import { useResource } from '@/app/api'
import { date, ms, reason, source, availability, siteState, num, siteOrigin } from '@/app/format'
import { useStream } from '@/app/stream'
import { Plot, metricBlue } from '@/app/plot'
import { Back, Empty, ErrorLine, Hours, Loading, Rows, Section, State, Stat, soft } from '@/app/ui'
import type { Check, Website } from '@/app/types'
import { Heartbeat } from './lists'

function CheckLog({ checks }: { checks: Check[] }) {
  return (
    <div className="check-log">
      {checks.length ? (
        checks.map((c, i) => (
          <div key={i}>
            <time>{date(c.checked_at)}</time>
            <State
              tone={c.ok ? 'good' : 'bad'}
              label={
                c.ok
                  ? c.status_code
                    ? `HTTP ${c.status_code}`
                    : '正常'
                  : reason(c.effective_reason, c.status_code)
              }
            />
            <span>
              {source(c.source_type)}
              {c.unversioned ? ' · 旧记录' : ''}
            </span>
            <b>{ms(c.latency_ms)}</b>
          </div>
        ))
      ) : (
        <Empty title="没有检查记录" />
      )}
    </div>
  )
}
type Batch = { checks: Check[]; next?: string | null }

// Fetch several small screens at a time. The server cursor is tied to the
// original range and configuration, even if new checks arrive while reading.
export function CheckPages({
  path,
  initial,
  onLatest,
}: {
  path: string
  initial?: Batch
  onLatest?: () => void
}) {
  const [trail, setTrail] = useState<{ cursor: string | null; offset: number }[]>([
    { cursor: null, offset: 0 },
  ])
  const [first, retain] = useState<Batch>()
  const { cursor, offset } = trail.at(-1)!
  const url = cursor ? `${path}${path.includes('?') ? '&' : '?'}before=${encodeURIComponent(cursor)}` : path
  const { value, error, refresh } = useResource<Batch>(!cursor && initial ? null : url)
  const page = !cursor && initial ? (first ?? initial) : value
  const end = offset + 12
  function latest() {
    retain(undefined)
    setTrail([{ cursor: null, offset: 0 }])
    if (initial) onLatest?.()
    else if (!cursor) refresh()
  }
  function next() {
    if (!page) return
    if (initial && !first) retain(initial)
    const step = end < page.checks.length ? { cursor, offset: end } : { cursor: page.next!, offset: 0 }
    setTrail((prev) => [...prev, step])
  }
  return (
    <>
      <ErrorLine message={error} retry={refresh} />
      {page ? <CheckLog checks={page.checks.slice(offset, end)} /> : !error && <Loading />}
      {(trail.length > 1 || page?.next || (page && end < page.checks.length)) && (
        <div className="log-pager">
          {trail.length > 1 && (
            <GlassButton
              size="sm"
              material="tinted"
              className={soft}
              onClick={() => (trail.length === 2 ? latest() : setTrail((x) => x.slice(0, -1)))}
            >
              上一页
            </GlassButton>
          )}
          {(trail.length > 2 || (error && trail.length > 1)) && (
            <GlassButton size="sm" material="tinted" className={soft} onClick={latest}>
              最新
            </GlassButton>
          )}
          <span className="muted" aria-live="polite">
            第 {trail.length} 页
          </span>
          {page && (end < page.checks.length || page.next) && (
            <GlassButton size="sm" material="tinted" className={soft} onClick={next}>
              下一页
            </GlassButton>
          )}
        </div>
      )}
    </>
  )
}
export function SiteFacts({ site: s }: { site: Website }) {
  const [label, tone] = siteState(s)
  const target = siteOrigin(s)
  const overdue = label === '等待复核'
  return (
    <>
      <div className="section-title">
        <h1>{s.name}</h1>
        <State label={label} tone={tone} />
      </div>
      {target && (
        <a className="inline-target" href={target} rel="noopener noreferrer" target="_blank">
          {target}
          <ExternalLink size={14} />
        </a>
      )}
      <dl className="reading-grid">
        <Stat label="可用率">{availability(s)}</Stat>
        <Stat label="最近耗时">{overdue ? '—' : ms(s.last_latency_ms)}</Stat>
        <Stat label="检查次数">{num(s.samples)}</Stat>
        <Stat label="失败次数">{num(s.samples - s.successes)}</Stat>
      </dl>
      <Heartbeat site={s} />
      <Rows
        rows={[
          ['检查来源', source(s.source_type)],
          ['最近检查', date(s.last_checked_at)],
          [
            '检查结果',
            !s.enabled
              ? '已暂停'
              : overdue
                ? '探针结果过期'
                : reason(s.last_effective_reason, s.last_status_code),
          ],
          ['请求方式', s.method],
          ['检查间隔', s.interval_sec + ' 秒'],
        ]}
      />
      {s.probe_priority && s.fallback_check && (
        <div className="backup-result">
          <State
            label={s.fallback_check.ok ? '备用检查正常' : '备用检查异常'}
            tone={s.fallback_check.ok ? 'good' : 'warn'}
          />
          <span>
            {reason(s.fallback_check.effective_reason, s.fallback_check.status_code)} ·{' '}
            {date(s.fallback_check.checked_at)}
          </span>
        </div>
      )}
    </>
  )
}
export default function SiteDetail() {
  const id = useParams().id || ''
  const [hours, set] = useState(24)
  const path = `/api/public/websites/${encodeURIComponent(id)}?hours=${hours}&limit=48`
  const frozen = useStream((s) => s.frozen)
  const { value: s, error, refresh } = useResource<Website>(path + '&trend=1', 60000)
  const points = useMemo(
    () =>
      s?.trend?.map(([time, y, ok]) => ({ time, y, note: ok ? '正常' : '检查失败' })) ??
      s?.checks
        .slice()
        .reverse()
        .map((c) => ({
          time: c.checked_at,
          y: c.latency_ms,
          note: c.ok ? '正常' : reason(c.effective_reason, c.status_code),
        })) ??
      [],
    [s],
  )
  const until = useMemo(
    () => (s?.as_of ? Date.parse(s.as_of) : frozen ? Date.parse(frozen) : Date.now()),
    [s, frozen],
  )
  return (
    <div className="stack">
      <div className="section-title">
        <Back to="/sites" label="网站" />
        <Hours value={hours} change={set} />
      </div>
      <ErrorLine message={error} retry={refresh} />
      {s ? (
        <div className="columns site-detail">
          <div className="stack">
            <section className="sheet">
              <SiteFacts site={s} />
            </section>
            <Section
              title="请求耗时"
              extra={
                s.trend &&
                s.samples > s.trend.length && <small className="muted">分段取样，优先显示失败和慢请求</small>
              }
            >
              <Plot
                label="检查耗时"
                points={points}
                until={until}
                hours={hours}
                lines={[{ name: '耗时', color: metricBlue, format: ms }]}
              />
            </Section>
          </div>
          <Section title="检查记录">
            <CheckPages key={`${id}-${hours}-${s.series}`} path={path} initial={s} onLatest={refresh} />
          </Section>
        </div>
      ) : (
        !error && <Loading />
      )}
    </div>
  )
}
