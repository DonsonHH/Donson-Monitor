import { memo, useState, useMemo } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { ArrowDown, ArrowUp, ChevronRight, Server, Globe2, MapPin, Clock3, Activity } from 'lucide-react'
import { GlassTabs } from '@/components/liquid-glass'
import { GlassSearch } from '@/components/liquid-glass/glass-search'
import { GlassSelect } from '@/components/liquid-glass/glass-select'
import { useStream, useReload } from '@/app/stream'
import {
  bytes,
  date,
  duration,
  locationOf,
  ms,
  pct,
  period,
  portion,
  reason,
  siteState,
  source,
  speed,
  state,
  valid,
  availability,
  price,
  pathId,
  siteOrigin,
} from '@/app/format'
import { Empty, ErrorLine, Loading, Meter, State } from '@/app/ui'
import type { Machine, Website } from '@/app/types'
import { useSites } from './sites'

export function NodeMark({ node }: { node: Machine }) {
  const code = node.region?.trim().toUpperCase()
  return (
    <span className="node-mark" aria-hidden>
      {/^[A-Z]{2}$/.test(code) ? code : <Server size={18} />}
    </span>
  )
}
export function Use({ value, label }: { value: number | null; label: string }) {
  return (
    <div className="use">
      <span>
        <small>{label}</small>
        {pct(value)}
      </span>
      <Meter value={value} />
    </div>
  )
}
export const MachineRow = memo(function MachineRow({
  node: n,
  admin = false,
  stale = false,
}: {
  node: Machine
  admin?: boolean
  stale?: boolean
}) {
  const [label, tone] = state(n),
    m = n.latest
  const current = !stale && n.status === 'online' ? m : null
  const cost = price(n)
  return (
    <Link className="machine-row" to={`${admin ? '/admin' : ''}/nodes/${pathId(n.uuid)}`}>
      <div className="entity">
        <NodeMark node={n} />
        <div>
          <strong>{n.name || '未命名节点'}</strong>
          <small>{[locationOf(n), n.hidden ? '隐藏' : '', cost].filter(Boolean).join(' · ')}</small>
        </div>
      </div>
      <State label={stale ? '上次采样' : label} tone={stale ? 'mute' : tone} />
      <Use label="CPU" value={m?.cpu ?? null} />
      <Use label="内存" value={portion(m?.ram, m?.ram_total)} />
      <Use label="磁盘" value={portion(m?.disk, m?.disk_total)} />
      <div className="rates">
        <span>
          <ArrowDown />
          {speed(current?.net_in)}
        </span>
        <span>
          <ArrowUp />
          {speed(current?.net_out)}
        </span>
      </div>
      <div className="row-period">
        <small>本期</small>
        {bytes(period(n))}
      </div>
      <div className="row-age">{duration(current?.uptime)}</div>
      <ChevronRight aria-hidden />
    </Link>
  )
})
export function MachineList({ nodes, admin = false }: { nodes: Machine[]; admin?: boolean }) {
  const stale = useStream((s) => s.state !== 'live' && s.state !== 'polling')
  return (
    <div className="machine-list">
      <div className="machine-head" aria-hidden>
        {['节点', '状态', 'CPU', '内存', '磁盘', '下载 / 上传', '本期流量', '运行时间', ''].map((label) => (
          <span key={label}>{label}</span>
        ))}
      </div>
      {nodes.map((n) => (
        <MachineRow key={n.uuid} node={n} admin={admin} stale={stale} />
      ))}
    </div>
  )
}
export const NodeSearch = memo(function NodeSearch({
  nodes,
  admin = false,
}: {
  nodes: Machine[]
  admin?: boolean
}) {
  const go = useNavigate()
  const layers = [
    {
      value: 'nodes',
      label: '节点',
      icon: <Server />,
      items: nodes.map((n) => ({
        value: pathId(n.uuid),
        label: n.name || '未命名节点',
        description: locationOf(n),
        keywords: [n.group, n.tags, n.os].filter(Boolean),
      })),
    },
  ]
  return (
    <GlassSearch
      label="搜索节点"
      placeholder="名称、地区或标签"
      className="w-full rounded-full bg-slate-100 dark:bg-slate-700"
      material="tinted"
      empty="没有匹配的节点"
      layers={layers}
      onAction={(item) => go(`${admin ? '/admin' : ''}/nodes/${item.value}`)}
    />
  )
})
export function Nodes() {
  const { list, roster, ready, error, state: link } = useStream(),
    refresh = useReload()
  const [order, setOrder] = useState('default'),
    [filter, setFilter] = useState('all')
  const sorted = useMemo(() => {
    const rows = list.filter(
      (n) =>
        filter === 'all' ||
        (filter === 'warn' && state(n)[1] !== 'good') ||
        (filter === 'up' && n.status === 'online'),
    )
    if (order === 'cpu') rows.sort((a, b) => (b.latest?.cpu ?? -1) - (a.latest?.cpu ?? -1))
    if (order === 'traffic') rows.sort((a, b) => (period(b) ?? -1) - (period(a) ?? -1))
    if (order === 'region') rows.sort((a, b) => a.region.localeCompare(b.region))
    return rows
  }, [list, order, filter])
  const current = link === 'live' || link === 'polling'
  return (
    <section className="sheet collection">
      <div className="section-title">
        <h1>
          节点 <em>{list.length}</em>
        </h1>
        <GlassTabs
          aria-label="节点状态"
          value={filter}
          className="bg-slate-100 dark:bg-slate-800"
          onValueChange={setFilter}
          options={[
            { value: 'all', label: '全部' },
            { value: 'up', label: '在线' },
            { value: 'warn', label: '需关注' },
          ]}
        />
      </div>
      <div className="finder">
        <NodeSearch nodes={roster} />
        <GlassSelect
          label="排序"
          className="w-full"
          value={order}
          onValueChange={(v) => v && setOrder(v)}
          options={[
            { value: 'default', label: '默认顺序' },
            { value: 'cpu', label: 'CPU 用量' },
            { value: 'traffic', label: '本期流量' },
            { value: 'region', label: '所在地区' },
          ]}
        />
      </div>
      {!current && ready && <ErrorLine message="正在展示最近一次采样" retry={refresh} />}
      {!ready ? (
        error ? (
          <Empty error title={error} retry={refresh} />
        ) : (
          <Loading />
        )
      ) : sorted.length ? (
        <MachineList nodes={sorted} />
      ) : (
        <Empty title={list.length ? '没有符合条件的节点' : '暂无公开节点'} />
      )}
    </section>
  )
}
export function Heartbeat({ site }: { site: Website }) {
  const ticks = site.checks?.slice(0, 48).reverse() || []
  return (
    <div
      className="heartbeat"
      role="img"
      aria-label={`最近 ${ticks.length} 次检查，${ticks.filter((c) => c.ok).length} 次正常`}
    >
      {Array.from({ length: 48 }, (_, i) => {
        const c = ticks[i - 48 + ticks.length]
        return (
          <i
            key={i}
            className={c ? (c.ok ? 'pass' : 'fail') : ''}
            title={
              c
                ? `${date(c.checked_at)} · ${c.ok ? '正常' : reason(c.effective_reason, c.status_code)} · ${ms(c.latency_ms)}`
                : undefined
            }
          />
        )
      })}
    </div>
  )
}
export function WebsiteRow({
  site: s,
  admin = false,
  warning,
}: {
  site: Website
  admin?: boolean
  warning?: string
}) {
  const [label, tone] = siteState(s)
  return (
    <Link to={`${admin ? '/admin' : ''}/sites/${s.id}`} className="website-row">
      <div className="entity">
        <span className="site-mark">
          <Globe2 />
        </span>
        <div>
          <strong>{s.name}</strong>
          {warning ? (
            <State label={warning} tone="warn" />
          ) : (
            <small>{siteOrigin(s) || source(s.source_type)}</small>
          )}
        </div>
      </div>
      <div className="site-status">
        <State tone={tone} label={label} />
        <small>
          {s.enabled && (tone === 'bad' || tone === 'warn')
            ? reason(s.last_effective_reason, s.last_status_code)
            : ms(s.last_latency_ms)}
        </small>
      </div>
      <Heartbeat site={s} />
      <div className="site-percent">
        {availability(s)}
        <small>24 小时</small>
      </div>
      <ChevronRight aria-hidden />
    </Link>
  )
}
export function Sites() {
  const { value, error, refresh } = useSites()
  const [filter, set] = useState('all')
  const go = useNavigate()
  const sites = value?.websites || []
  const shown = sites.filter(
    (s) => filter === 'all' || (filter === 'active' ? s.enabled : ['warn', 'bad'].includes(siteState(s)[1])),
  )
  return (
    <section className="sheet collection">
      <div className="section-title">
        <h1>
          网站 <em>{sites.length}</em>
        </h1>
        <GlassTabs
          aria-label="网站状态"
          className="bg-slate-100 dark:bg-slate-800"
          value={filter}
          onValueChange={set}
          options={[
            { value: 'all', label: '全部' },
            { value: 'active', label: '监测中' },
            { value: 'warn', label: '需关注' },
          ]}
        />
      </div>
      <div className="site-tools">
        <GlassSearch
          label="搜索网站"
          placeholder="网站名称或地址"
          empty="没有匹配的网站"
          className="w-full max-w-sm rounded-full bg-slate-100 dark:bg-slate-700"
          material="tinted"
          layers={[
            {
              value: 'sites',
              label: '网站',
              icon: <Globe2 />,
              items: sites.map((s) => ({
                value: String(s.id),
                label: s.name,
                description: s.url || undefined,
              })),
            },
          ]}
          onAction={(i) => go('/sites/' + i.value)}
        />
        <span>最近 48 次检查</span>
      </div>
      <ErrorLine message={error} retry={refresh} />
      {!value ? (
        !error && <Loading />
      ) : shown.length ? (
        shown.map((s) => <WebsiteRow key={s.id} site={s} />)
      ) : (
        <Empty title={sites.length ? '没有符合条件的网站' : '暂无公开网站'} />
      )}
    </section>
  )
}
export function MachineFacts({ node: n }: { node: Machine }) {
  return (
    <div className="short-facts">
      <span>
        <MapPin />
        {locationOf(n)}
      </span>
      <span>
        <Activity />
        {[
          n.cpu_cores > 0 ? n.cpu_cores + ' 核' : '',
          valid(n.mem_total) && n.mem_total > 0 ? bytes(n.mem_total) : '',
          n.os,
        ]
          .filter(Boolean)
          .join(' · ') || '暂无硬件信息'}
      </span>
      <span>
        <Clock3 />
        {date(n.last_seen)}
      </span>
    </div>
  )
}
