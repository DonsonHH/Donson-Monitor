import { useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { GlassButton } from '@/components/liquid-glass'
import {
  ArrowDown,
  ArrowUp,
  ChevronRight,
  Globe2,
  CheckCircle2,
  Server,
  ArrowLeftRight,
  ChevronDown,
  AlertTriangle,
} from 'lucide-react'

import {
  GlassPopover,
  GlassPopoverContent,
  GlassPopoverTitle,
  GlassPopoverDescription,
  GlassPopoverTrigger,
  GlassPopoverClose,
} from '@/components/liquid-glass/glass-popover'
import { useResource } from '@/app/api'
import { useStream, useReload } from '@/app/stream'
import type { Throughput } from '@/app/types'
import { bytes, dash, date, period, reason, siteState, speed, state, total, ms, pathId } from '@/app/format'
import { Connection, Empty, ErrorLine, Hours, Loading, Section, State, skyButton, soft } from '@/app/ui'
import { metricBlue, metricTeal, Plot } from '@/app/plot'
import { MachineList, Heartbeat } from './lists'
import { useSites } from './sites'

export function Summary() {
  const { list, state: link, ready } = useStream()
  const { value, error } = useSites()
  const fresh = ready && (link === 'live' || link === 'polling')
  const up = list.filter((n) => n.status === 'online').length
  const unknown = list.filter((n) => n.status === 'unknown' || n.status === 'syncing').length
  const sites = value?.websites.filter((s) => s.enabled)
  const passing = sites?.filter((s) => siteState(s)[1] === 'good').length
  const volume = total(list.map(period))
  const [amount, unit] = bytes(volume).split(' ')
  return (
    <div className="summary">
      <div className="summary-item">
        <div>
          <Server />
          在线节点
        </div>
        <Link to="/nodes">
          {fresh && (up > 0 || !unknown) ? up : dash}
          <small> / {ready ? list.length : dash}</small>
        </Link>
        {fresh && unknown > 0 && <small className="pending-count">{unknown} 台待确认</small>}
      </div>
      <div className="summary-item">
        <div>
          <Globe2 />
          正常网站
        </div>
        <Link to="/sites">
          {!error && sites ? passing : dash}
          <small> / {sites?.length ?? dash}</small>
        </Link>
      </div>
      <div className="summary-item">
        <div>
          <ArrowLeftRight />
          本期流量
        </div>
        <span>
          {amount}
          <small> {unit}</small>
        </span>
      </div>
    </div>
  )
}
export function LiveStatus() {
  const [opened, show] = useState(false)
  const { state, time, frozen } = useStream()
  const refresh = useReload()
  // Delay the popover's GPU work until the first request for details.
  if (!opened)
    return (
      <GlassButton
        aria-label="连接详情"
        aria-haspopup="dialog"
        aria-expanded={false}
        size="lg"
        material="tinted"
        className={`!px-5 ${skyButton}`}
        onClick={() => show(true)}
        icon={<ChevronDown />}
      >
        <Connection />
      </GlassButton>
    )
  const text = {
    connecting: '正在接收最新状态',
    live: '实时连接正常',
    offline: '连接已断开',
    polling: '定时刷新中',
    frozen: '正在查看只读快照',
  }[state]
  return (
    // The press halo samples this surface. A saturated backing can make it fully opaque.
    <div className="inline-flex shrink-0 rounded-full bg-[#8b9cb0]/40 dark:bg-transparent">
      <GlassPopover surface="liquid" defaultOpen>
        <GlassPopoverTrigger aria-label="连接详情" className={skyButton}>
          <Connection />
          <ChevronDown />
        </GlassPopoverTrigger>
        <GlassPopoverContent align="end" className="dark:text-white">
          <GlassPopoverTitle>{text}</GlassPopoverTitle>
          <GlassPopoverDescription>
            {time ? `上次更新于 ${date(frozen || time)}。` : '等待第一份完整状态。'}
            {state === 'offline' ? '离线期间保留上次采样。' : ''}
          </GlassPopoverDescription>
          <GlassPopoverClose onClick={refresh}>重新连接</GlassPopoverClose>
        </GlassPopoverContent>
      </GlassPopover>
    </div>
  )
}
const lines: [import('@/app/plot').Line, import('@/app/plot').Line] = [
  { name: '下载', color: metricBlue, format: speed },
  { name: '上传', color: metricTeal, format: speed },
]
function Rates() {
  const { list, state: link } = useStream()
  const ready = link === 'live' || link === 'polling'
  const online = list.filter((n) => n.status === 'online')
  return (
    <div className="rate-readings">
      <div>
        <span>
          <ArrowDown />
          下载
        </span>
        <b>{ready ? speed(total(online.map((n) => n.latest?.net_in))) : dash}</b>
      </div>
      <div>
        <span>
          <ArrowUp />
          上传
        </span>
        <b>{ready ? speed(total(online.map((n) => n.latest?.net_out))) : dash}</b>
      </div>
    </div>
  )
}
function Network() {
  const [hours, setHours] = useState(6)
  const history = useResource<Throughput>('/api/public/throughput?hours=' + hours, 60000)
  const points = useMemo(
    () =>
      history.value?.samples.map((p) => ({
        time: p.time,
        y: p.down,
        other: p.up,
        note: p.reporters + ' 个节点上报',
      })) || [],
    [history.value],
  )
  return (
    <Section title="网络速率" className="network" extra={<Hours value={hours} change={setHours} />}>
      <Rates />
      <ErrorLine message={history.error} retry={history.refresh} />
      {history.value ? (
        <Plot
          points={points}
          lines={lines}
          hours={hours}
          until={Date.parse(history.value.until)}
          label="各采样时段的下载和上传速率"
        />
      ) : (
        !history.error && <Loading />
      )}
    </Section>
  )
}
function Attention() {
  const { value, error, refresh } = useSites()
  const { list, ready, state: connection, error: streamError } = useStream()
  const reload = useReload()
  const issues = [
    ...list
      .filter((n) =>
        connection === 'live' || connection === 'polling' ? ['bad', 'warn'].includes(state(n)[1]) : false,
      )
      .map((n) => ({
        title: n.name,
        caption: state(n)[0],
        tone: state(n)[1],
        time: n.last_seen,
        to: '/nodes/' + pathId(n.uuid),
        icon: Server,
      })),
    ...(value?.websites || [])
      .filter((s) => s.enabled && siteState(s)[1] !== 'good')
      .map((s) => ({
        title: s.name,
        caption:
          siteState(s)[0] === '等待复核' ? '等待复核' : reason(s.last_effective_reason, s.last_status_code),
        tone: siteState(s)[1],
        time: s.down_since || s.last_checked_at,
        to: '/sites/' + s.id,
        icon: Globe2,
      })),
    ...(value?.websites || [])
      .filter((s) => s.enabled && s.probe_priority && s.fallback_check?.ok === false)
      .map((s) => ({
        title: s.name,
        caption: '备用检查异常',
        tone: 'warn' as const,
        time: s.fallback_check?.checked_at,
        to: '/sites/' + s.id,
        icon: AlertTriangle,
      })),
  ]
  const loaded = ready && value && (connection === 'live' || connection === 'polling') && !error
  const [expanded, expand] = useState(false)
  const ordered = issues.sort((a, b) => Number(b.tone === 'bad') - Number(a.tone === 'bad'))
  return (
    <Section
      title="需要关注"
      className="attention"
      extra={
        <span className="quantity" data-empty={!issues.length}>
          {loaded ? issues.length : dash}
        </span>
      }
    >
      <ErrorLine message={error} retry={refresh} />
      <ErrorLine message={streamError} retry={reload} />
      {ordered.length ? (
        <div className="issue-list">
          {ordered
            .slice(0, expanded ? undefined : 3)
            .map(({ title, caption, tone, time, to, icon: Icon }, i) => (
              <Link key={to + i} to={to} className="issue" data-tone={tone}>
                <span className="issue-icon">
                  <Icon />
                </span>
                <div>
                  <strong>{title}</strong>
                  <small>{caption}</small>
                </div>
                <time>{date(time, 'short')}</time>
                <ChevronRight />
              </Link>
            ))}
          {ordered.length > 3 && (
            <div className="more-issues">
              <GlassButton size="sm" material="tinted" className={soft} onClick={() => expand(!expanded)}>
                {expanded ? '收起' : `其余 ${ordered.length - 3} 项`}
              </GlassButton>
            </div>
          )}
        </div>
      ) : loaded ? (
        list.some((n) => n.status === 'unknown' || n.status === 'syncing') ? (
          <div className="all-clear">
            <Server />
            <strong>部分节点尚待确认</strong>
          </div>
        ) : value?.websites.length || list.length ? (
          <div className="all-clear">
            <CheckCircle2 />
            <strong>当前无异常</strong>
          </div>
        ) : (
          <Empty title="暂无监测对象" />
        )
      ) : (
        !error && !streamError && <Loading>等待最新状态…</Loading>
      )}
    </Section>
  )
}
function Preview() {
  const { list, ready, error } = useStream(),
    refresh = useReload()
  return (
    <Section title="节点状态" link="/nodes" className="node-preview">
      {ready ? (
        list.length ? (
          <MachineList nodes={list.slice(0, 8)} />
        ) : (
          <Empty title="暂无公开节点" />
        )
      ) : error ? (
        <Empty title={error} error retry={refresh} />
      ) : (
        <Loading />
      )}
    </Section>
  )
}
function SitePreview() {
  const { value, error, refresh } = useSites()
  return (
    <Section title="网站监测" link="/sites" className="website-preview">
      <ErrorLine message={error} retry={refresh} />
      {!value ? (
        !error && <Loading />
      ) : !value.websites.length ? (
        <Empty title="暂无公开网站" />
      ) : (
        value.websites.slice(0, 6).map((s) => {
          const [label, tone] = siteState(s)
          return (
            <Link key={s.id} to={'/sites/' + s.id} className="website-mini">
              <div>
                <strong>{s.name}</strong>
                <span>{tone === 'good' ? ms(s.last_latency_ms) : <State label={label} tone={tone} />}</span>
              </div>
              <Heartbeat site={s} />
            </Link>
          )
        })
      )}
    </Section>
  )
}
export default function Overview() {
  return (
    <div className="overview">
      <Network />
      <Attention />
      <Preview />
      <SitePreview />
    </div>
  )
}
