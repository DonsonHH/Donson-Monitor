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

export function CheckLog({ checks }: { checks: Check[] }) {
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
  const [hours, set] = useState(24),
    [limit, more] = useState(12)
  const frozen = useStream((s) => s.frozen)
  const {
    value: s,
    error,
    refresh,
  } = useResource<Website>(`/api/public/websites/${encodeURIComponent(id)}?hours=${hours}&limit=500`, 60000)
  const points = useMemo(
    () =>
      s?.checks
        .slice()
        .reverse()
        .map((c) => ({
          time: c.checked_at,
          y: c.latency_ms,
          note: c.ok ? '正常' : reason(c.effective_reason, c.status_code),
        })) || [],
    [s],
  )
  const until = useMemo(() => (frozen ? Date.parse(frozen) : Date.now()), [s, frozen])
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
            <Section title="请求耗时">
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
            <CheckLog checks={s.checks.slice(0, limit)} />
            {s.checks.length > limit && (
              <GlassButton onClick={() => more(limit + 30)} material="tinted" className={soft}>
                更多记录
              </GlassButton>
            )}
          </Section>
        </div>
      ) : (
        !error && <Loading />
      )}
    </div>
  )
}
