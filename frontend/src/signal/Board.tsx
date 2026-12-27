import { websiteOutcome, checkDuration } from './websiteOutcome'
import { coalesceWebsiteReads } from './probeUpdates'
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom'
import {
  ArrowDownLeft,
  ArrowUpRight,
  Server,
  ChevronRight,
  MapPin,
  ChevronLeft,
  RefreshCw,
  Radio,
  Inbox,
  ArrowLeft,
  TriangleAlert,
  Clock3,
  Globe2,
} from 'lucide-react'
import {
  GlassCard,
  GlassButton,
  GlassButtonGroup,
  GlassButtonGroupItem,
  GlassTabs,
} from '@/components/liquid-glass'
import { GlassSearch, type GlassSearchLayer } from '@/components/liquid-glass/glass-search'
import { GlassSelect } from '@/components/liquid-glass/glass-select'
import {
  GlassPopover,
  GlassPopoverTrigger,
  GlassPopoverContent,
  GlassPopoverTitle,
  GlassPopoverDescription,
  GlassPopoverClose,
} from '@/components/liquid-glass/glass-popover'
import {
  GlassAccordion,
  GlassAccordionItem,
  GlassAccordionTrigger,
  GlassAccordionContent,
} from '@/components/liquid-glass/glass-accordion'
import { FallbackStatus, websiteLabel, useProbeFreshness } from './websiteState'
import Flag from '../components/Flag'
import { useAuth } from '../contexts/AuthContext'
import { useLiveData } from '../contexts/LiveDataContext'
import { candidateSnapshot } from './snapshot'
import { fetchPublicBootstrap, type PublicBootstrapPayload } from '../utils/publicBootstrap'
import { subscribePublicDataUpdated } from '../utils/publicDataEvents'
import { subscribeWebsiteMonitorsUpdated } from '../utils/websiteMonitorEvents'
import { formatBytes, formatSpeed, formatUptime } from '../utils/format'
import { historyWindow, historySegments } from './history'
import type { ClientInfo } from '../types'
import type { WebsiteMonitorSummary } from '../components/WebsiteMonitorList'
import { nodeRows, places, percent, statusClass, ratio, type NodeRow } from './model'

function Status({ value }: { value: string }) {
  return (
    <span className={'sig-status ' + statusClass(value)}>
      <i />
      {value}
    </span>
  )
}
function Meter({ value, label }: { value: number | null; label: string }) {
  return (
    <div className="sig-meter">
      <span>{label}</span>
      <b>{percent(value)}</b>
      <div>
        <i
          className={value != null && value >= 85 ? 'hot' : ''}
          style={{ width: Math.min(100, Math.max(0, value ?? 0)) + '%' }}
        />
      </div>
    </div>
  )
}
function RegionMap({
  rows,
  select,
  active,
}: {
  rows: NodeRow[]
  select: (code: string) => void
  active: string
}) {
  const regions = [...new Set(rows.map((r) => r.code))].filter((code) => places[code])
  return (
    <div className="sig-map" aria-label="节点地区分布">
      <div className="sig-coast" />
      {regions.map((code) => {
        const [x, y] = places[code],
          members = rows.filter((r) => r.code === code)
        const title = members.map((r) => r.c.name + ' · ' + r.state).join(' / ')
        const state =
          members.find((r) => !r.online)?.state ||
          members.find((r) => r.state === '高负载')?.state ||
          members[0].state
        return (
          <button
            key={code}
            aria-pressed={active === code}
            aria-label={code + ' ' + title}
            title={title}
            className={'pin ' + statusClass(state)}
            style={{ left: (x + 180) / 3.6 + '%', top: (84 - y) / 1.44 + '%' }}
            onClick={() => select(active === code ? '' : code)}
          >
            <i />
            <span>
              {code} · {members.length}
            </span>
          </button>
        )
      })}
    </div>
  )
}
function Empty({ children }: { children: string }) {
  return (
    <div className="sig-empty">
      <Inbox />
      {children}
    </div>
  )
}
function BoardHead({
  rows,
  filter,
  select,
  active,
  ready,
}: {
  rows: NodeRow[]
  filter: (s: string) => void
  select: (s: string) => void
  active: string
  ready: boolean
}) {
  const online = rows.filter((r) => (candidateSnapshot ? r.data : r.online))
  const total = (key: 'net_in' | 'net_out') =>
    online.some((r) => r.data) ? formatSpeed(online.reduce((v, r) => v + (r.data?.[key] || 0), 0)) : '—'
  return (
    <section className="sig-hero">
      <div className="sig-numbers">
        <div className="sig-kicker">
          <Radio size={17} />
          {candidateSnapshot ? '有历史的节点' : '在线节点'}
        </div>
        <div className="sig-count">
          <strong>{ready ? online.length : '—'}</strong>
          <span>/ {rows.length}</span>
        </div>
        <div className="sig-breakdown">
          <GlassButtonGroup size="md" aria-label="按节点状态筛选">
            {(candidateSnapshot ? ['有采样', '无记录'] : ['在线', '高负载', '离线']).map((s) => (
              <GlassButtonGroupItem className="!px-2" key={s} onClick={() => filter(s)}>
                <Status value={s === '在线' ? '正常' : s} />
                <b>{ready ? rows.filter((r) => r.state === s).length : '—'}</b>
              </GlassButtonGroupItem>
            ))}
          </GlassButtonGroup>
        </div>
        <GlassCard
          tintAmount="clear"
          tintColor="#122d5730"
          className="mt-5 w-full max-w-[330px] rounded-[22px]"
        >
          <div className="sig-throughput">
            <div>
              <span>
                <ArrowDownLeft />
                {candidateSnapshot ? '采样下载' : '实时下载'}
              </span>
              <b>{total('net_in')}</b>
            </div>
            <div>
              <span>
                <ArrowUpRight />
                {candidateSnapshot ? '采样上传' : '实时上传'}
              </span>
              <b>{total('net_out')}</b>
            </div>
          </div>
        </GlassCard>
      </div>
      <RegionMap rows={rows} select={select} active={active} />
    </section>
  )
}
const compact = matchMedia('(max-width:359px)')
function watchWidth(fn: () => void) {
  compact.addEventListener('change', fn)
  return () => compact.removeEventListener('change', fn)
}
function Nodes({ rows, ready }: { rows: NodeRow[]; ready: boolean }) {
  const [filter, setFilter] = useState('全部'),
    [region, setRegion] = useState(''),
    [sort, setSort] = useState('默认顺序')
  const navigate = useNavigate()
  const small = useSyncExternalStore(watchWidth, () => compact.matches)
  const layers: GlassSearchLayer[] = [
    {
      value: 'nodes',
      label: '节点',
      icon: <Server />,
      items: rows.map(({ c }) => ({
        value: c.uuid,
        label: c.name,
        description: [c.region, c.group].filter(Boolean).join(' · '),
        keywords: [c.region, c.group, c.public_remark, c.tags].filter(Boolean).map(String),
      })),
    },
    {
      value: 'regions',
      label: '地区',
      icon: <MapPin />,
      items: [...new Set(rows.map((r) => r.code))].filter(Boolean).map((code) => {
        const group = rows.filter((r) => r.code === code)
        const area = group[0].c.region
        return {
          value: code,
          label: area && area !== code ? area + ' · ' + code : code,
          description: group.length + ' 个节点',
          keywords: group.map((r) => r.c.name),
        }
      }),
    },
  ]
  const shown = rows.filter((r) => (filter === '全部' || filter === r.state) && (!region || r.code === region))
  const score = (r: NodeRow) =>
    sort === '下载速率'
      ? (r.data?.net_in ?? -1)
      : sort === 'CPU 使用率'
        ? (r.meters[0] ?? -1)
        : sort === '内存使用率'
          ? (r.meters[1] ?? -1)
          : 0
  if (sort !== '默认顺序') shown.sort((a, b) => score(b) - score(a))
  return (
    <>
      <BoardHead
        rows={rows}
        ready={ready}
        active={region}
        select={(s) => {
          setRegion(s)
          setFilter('全部')
        }}
        filter={(s) => {
          setFilter(s)
          setRegion('')
        }}
      />
      <section className="sig-list sig-inventory">
        <div className="sig-toolbar">
          <h2>
            节点列表 <small>{shown.length}</small>
          </h2>
          <div className="sig-status-tabs">
            <GlassTabs
              size={small ? 'md' : 'lg'}
              aria-label="节点状态"
              value={filter}
              onValueChange={setFilter}
              options={(candidateSnapshot
                ? ['全部', '有采样', '无记录']
                : ['全部', '在线', '高负载', '离线']
              ).map((value) => ({ value, label: value === '在线' ? '正常' : value }))}
            />
          </div>
          <div className="sig-tools">
            <div className="sig-find">
              <GlassSearch
                label="搜索节点"
                placeholder="搜索节点或地区"
                empty="未找到匹配节点"
                layers={layers}
                className="w-full"
                onAction={(item, layer) => {
                  if (layer.value === 'regions') {
                    setRegion(item.value)
                    setFilter('全部')
                  } else navigate('/instance/' + encodeURIComponent(item.value))
                }}
              />
            </div>
            <GlassSelect
              className="!w-[144px] !gap-0"
              label={<span className="sr-only">排序方式</span>}
              value={sort}
              onValueChange={(v) => setSort(v || '默认顺序')}
              options={['默认顺序', 'CPU 使用率', '内存使用率', '下载速率'].map((value) => ({
                value,
                label: value,
              }))}
            />
          </div>
        </div>
        {region && (
          <div className="sig-chip-row">
            <GlassButton size="sm" onClick={() => setRegion('')}>
              地区 · {region} ×
            </GlassButton>
          </div>
        )}
        <div className="sig-grid sig-columns">
          {['节点 / 地区', '状态', 'CPU', '内存', '磁盘', '下载 / 上传', '运行时间', ''].map((s) => (
            <span key={s}>{s}</span>
          ))}
        </div>
        {shown.map(({ c, meters, data, state }) => (
          <Link key={c.uuid} className="sig-grid sig-row" to={'/instance/' + encodeURIComponent(c.uuid)}>
            <div className="sig-name">
              <Flag region={c.region} size={20} />
              <div>
                <b>
                  {c.name}
                  {c.hidden ? ' · 隐藏' : ''}
                </b>
                <small title={c.region}>
                  {c.region?.length === 2 && c.public_remark
                    ? c.public_remark
                    : c.region || c.group || '未知地区'}
                </small>
              </div>
            </div>
            <Status value={state === '在线' ? '正常' : state} />
            {meters.map((v, i) => (
              <Meter key={i} value={v} label={['CPU', '内存', '磁盘'][i]} />
            ))}
            <div className="sig-speed">
              <span>
                <ArrowDownLeft />
                {data ? formatSpeed(data.net_in) : '—'}
              </span>
              <span>
                <ArrowUpRight />
                {data ? formatSpeed(data.net_out) : '—'}
              </span>
            </div>
            <div className="sig-uptime">
              <Clock3 />
              {data?.uptime != null ? formatUptime(data.uptime).split(' ').slice(0, 2).join(' ') : '—'}
            </div>
            <ChevronRight className="sig-go" size={16} />
          </Link>
        ))}
        {!shown.length && <Empty>{rows.length ? '没有匹配的节点' : '暂时没有可见节点'}</Empty>}
      </section>
    </>
  )
}
function History({ row }: { row: NodeRow }) {
  const [hours, setHours] = useState(6),
    [history, setHistory] = useState<Awaited<ReturnType<typeof historyWindow>> | null>(null),
    [failed, setFailed] = useState(false),
    [retry, setRetry] = useState(0)
  const { isAuthenticated } = useAuth()
  const points = history?.items
  const [metric, setMetric] = useState('CPU')
  useEffect(() => {
    const controller = new AbortController()
    setFailed(false)
    setHistory(null)
    historyWindow(row.c.uuid, hours, isAuthenticated, controller.signal, candidateSnapshot)
      .then((data) => {
        if (!controller.signal.aborted) setHistory(data)
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
    return () => controller.abort()
  }, [hours, row.c.uuid, retry, isAuthenticated])
  const values =
    points?.map((p) =>
      metric === 'CPU' ? p.cpu : metric === '内存' ? ratio(p.ram, p.ram_total) : ratio(p.disk, p.disk_total),
    ) || []
  const segments = history ? historySegments(history.items, values, history.start, history.end) : []
  const time = (v: number) => new Date(v).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
  return (
    <section className="sig-list sig-history">
      <div className="sig-toolbar">
        <h2>负载历史</h2>
        <GlassTabs
          aria-label="历史指标"
          value={metric}
          onValueChange={setMetric}
          options={['CPU', '内存', '磁盘'].map((value) => ({ value, label: value }))}
        />
        <GlassTabs
          aria-label="历史时段"
          value={String(hours)}
          onValueChange={(v) => setHours(Number(v))}
          options={[1, 6, 24].map((n) => ({ value: String(n), label: n + ' 小时' }))}
        />
      </div>
      {failed ? (
        <GlassButton icon={<RefreshCw />} onClick={() => setRetry((n) => n + 1)}>
          历史读取失败，重试
        </GlassButton>
      ) : !points ? (
        <Empty>正在读取历史…</Empty>
      ) : !points.length || !segments.length ? (
        <Empty>这段时间没有采样记录</Empty>
      ) : (
        <>
          <div className="sig-chart">
            {[100, 75, 50, 25, 0].map((v) => (
              <div className="sig-tick" style={{ top: 100 - v + '%' }} key={v}>
                {v}%
              </div>
            ))}
            <svg
              role="img"
              aria-label={metric + ' 使用率趋势'}
              viewBox="0 0 1000 200"
              preserveAspectRatio="none"
            >
              {segments.map((chunk, i) =>
                chunk.length === 1 ? (
                  <circle key={i} cx={chunk[0][0]} cy={chunk[0][1]} r="2.5" fill="currentColor" />
                ) : (
                  <polyline
                    key={i}
                    vectorEffect="non-scaling-stroke"
                    points={chunk.map((p) => p.join(',')).join(' ')}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.4"
                  />
                ),
              )}
            </svg>
          </div>
          <div className="sig-axis">
            <span>{time(history!.start)}</span>
            <span>
              {history?.truncated ? '仅最近 ' : ''}
              {points.length} 个采样 · 峰值 {percent(Math.max(...values.map((n) => n ?? 0)))}
            </span>
            <span>{time(history!.end)}</span>
          </div>
        </>
      )}
    </section>
  )
}
function Detail({ row, rows }: { row: NodeRow; rows: NodeRow[] }) {
  const navigate = useNavigate()
  const index = rows.indexOf(row)
  const open = (offset: number) =>
    navigate('/instance/' + encodeURIComponent(rows[(index + offset + rows.length) % rows.length].c.uuid), {
      replace: true,
    })
  const { c, data, state, meters } = row
  return (
    <>
      <div className="sig-paging">
        <GlassButton asChild iconPosition="start" icon={<ArrowLeft />}>
          <Link to="/">全部节点</Link>
        </GlassButton>
        {rows.length > 1 && (
          <GlassButtonGroup aria-label="切换节点">
            <GlassButtonGroupItem aria-label="上一个节点" onClick={() => open(-1)}>
              <ChevronLeft />
            </GlassButtonGroupItem>
            <GlassButtonGroupItem aria-label="下一个节点" onClick={() => open(1)}>
              <ChevronRight />
            </GlassButtonGroupItem>
          </GlassButtonGroup>
        )}
      </div>
      <div className="sig-title">
        <h1>
          <Flag region={c.region} />
          {c.name}
        </h1>
        <Status value={state} />
      </div>
      <div className="sig-spec">
        {[c.region, c.os, c.arch, c.cpu_name, c.cpu_cores && c.cpu_cores + ' 核', c.public_remark]
          .filter(Boolean)
          .join(' · ')}
      </div>
      <div className="sig-detail">
        {['CPU', '内存', '磁盘'].map((s, i) => (
          <div key={s}>
            <Meter value={meters[i]} label={s} />
            <small>
              {!data
                ? candidateSnapshot
                  ? '无历史样本'
                  : '未收到实时数据'
                : i === 0
                  ? data.load == null ? '平均负载不可用' : '平均负载 ' + data.load
                  : i === 1
                    ? formatBytes(data.ram) + ' / ' + formatBytes(data.ram_total)
                    : data.disk == null || !data.disk_total ? '磁盘数据不可用' : formatBytes(data.disk) + ' / ' + formatBytes(data.disk_total)}
            </small>
          </div>
        ))}
      </div>
      <History row={row} />
      <section className="sig-list sig-facts">
        {[
          [candidateSnapshot ? '采样下载' : '实时下载', data && formatSpeed(data.net_in)],
          [candidateSnapshot ? '采样上传' : '实时上传', data && formatSpeed(data.net_out)],
          ['接口累计接收', data && formatBytes(data.net_total_down)],
          ['接口累计发送', data && formatBytes(data.net_total_up)],
          ['运行时间', data?.uptime != null ? formatUptime(data.uptime) : '—'],
          ['TCP 连接', data?.connections],
        ].map(([k, v]) => (
          <div key={k}>
            <small>{k}</small>
            <b>{v ?? '—'}</b>
          </div>
        ))}
      </section>
      {!candidateSnapshot && (
        <div className="sig-more">
          <GlassButton asChild icon={<ChevronRight />} iconPosition="end">
            <Link to={'/telemetry/' + encodeURIComponent(c.uuid)}>查看延迟、GPU 与详细历史</Link>
          </GlassButton>
        </div>
      )}
    </>
  )
}
function Websites() {
  const [rawSites, setSites] = useState<WebsiteMonitorSummary[] | null>(null),
    [failed, setFailed] = useState(false),
    [epoch, setEpoch] = useState(0)
  const { isAuthenticated } = useAuth()
  const refreshRef = useRef<() => void>(() => {})
  const fresh = useProbeFreshness(rawSites ?? [], () => refreshRef.current())
  const sites = rawSites ? fresh : null
  useEffect(() => {
    const controller = new AbortController()
    async function refresh() {
      try {
        const res = await fetch(
          '/api/websites?hours=24&_fresh=1' + (isAuthenticated ? '&include_hidden=1' : ''),
          {
            signal: controller.signal,
            cache: 'no-store',
          },
        )
        if (!res.ok) throw Error()
        const data = await res.json()
        if (!Array.isArray(data)) throw Error()
        if (controller.signal.aborted) return
        setSites(data)
        setFailed(false)
      } catch {
        if (!controller.signal.aborted) setFailed(true)
      }
    }
    const reads = coalesceWebsiteReads(refresh)
    refreshRef.current = reads.request
    reads.request()
    const unsub = candidateSnapshot ? () => {} : subscribeWebsiteMonitorsUpdated(reads.request)
    const timer = candidateSnapshot
      ? undefined
      : window.setInterval(() => {
          if (!document.hidden) reads.request()
        }, 120000)
    return () => {
      controller.abort()
      reads.close()
      unsub()
      clearInterval(timer)
    }
  }, [epoch, isAuthenticated])
  return (
    <>
      <div className="sig-title">
        <h1>网站监测</h1>
        <GlassButton
          icon={<RefreshCw />}
          aria-label="刷新网站"
          className="w-10 !px-0"
          onClick={() => setEpoch((n) => n + 1)}
        />
      </div>
      {failed && <Empty>网站数据暂时不可用</Empty>}
      {!sites && !failed && <Empty>正在读取检查记录…</Empty>}
      {sites?.length === 0 && <Empty>暂无公开的网站监测</Empty>}
      {!!sites?.length && (
        <GlassAccordion variant="tiles" collapsible>
          {sites.map((s) => {
            const checks = [...s.checks].sort((a, b) => Date.parse(a.checked_at) - Date.parse(b.checked_at))
            return (
              <GlassAccordionItem value={String(s.id)} key={s.id}>
                <GlassAccordionTrigger>
                  <span className="sig-site-check">
                    <Globe2 size={19} />
                    <span className="sig-site-name">
                      <b>{s.name}</b>
                      <FallbackStatus site={s} compact />
                    </span>
                    <Status value={websiteLabel(s)} />
                    <span>{websiteOutcome(s) ?? checkDuration(s.last_latency_ms)}</span>
                  </span>
                </GlassAccordionTrigger>
                <GlassAccordionContent>
                  {s.probe_priority && (
                    <div className="sig-source-pair">
                      <div>
                        <span>远端探针</span>
                        <b>{websiteLabel(s)}</b>
                        <time>
                          {s.last_checked_at
                            ? new Date(s.last_checked_at).toLocaleString('zh-CN', {
                                month: '2-digit',
                                day: '2-digit',
                                hour: '2-digit',
                                minute: '2-digit',
                                hourCycle: 'h23',
                              })
                            : '暂无上报'}
                        </time>
                      </div>
                      <div>
                        <span>本地备用检查</span>
                        <FallbackStatus site={s} />
                      </div>
                    </div>
                  )}
                  <div className="sig-heartbeat">
                    {checks.map((c, i) => (
                      <i
                        key={i}
                        className={c.ok ? '' : 'miss'}
                        title={
                          new Date(c.checked_at).toLocaleString() +
                          ' · ' +
                          (c.ok ? c.latency_ms == null ? '正常' : c.latency_ms + ' ms' : '失败')
                        }
                      />
                    ))}
                  </div>
                  <div className="sig-spec">
                    {s.status === 'down' && s.last_latency_ms != null && `耗时 ${checkDuration(s.last_latency_ms)} · `}
                    {s.url || '地址已隐藏'} · {candidateSnapshot ? '快照前' : '最近'} 24 小时{' '}
                    {checks.length
                      ? '抽样成功率 ' +
                        ((checks.filter((c) => c.ok).length / checks.length) * 100).toFixed(1) +
                        '%'
                      : '暂无记录'}{' '}
                    ·{' '}
                    {s.probe_priority
                      ? '远端探针'
                      : s.last_checked_at
                        ? new Date(s.last_checked_at).toLocaleString()
                        : '等待首次检查'}
                  </div>
                </GlassAccordionContent>
              </GlassAccordionItem>
            )
          })}
        </GlassAccordion>
      )}
    </>
  )
}
export default function Board() {
  const { uuid } = useParams(),
    location = useLocation()
  const { authLoading, isAuthenticated } = useAuth()
  const { liveData, error, refresh, streaming, snapshotReady } = useLiveData()
  const [samples, setSamples] = useState<PublicBootstrapPayload['candidate_samples']>()
  const [clients, setClients] = useState<ClientInfo[] | null>(null),
    [failed, setFailed] = useState(false),
    [retry, setRetry] = useState(0)
  useEffect(() => {
    if (authLoading) return
    let current = true
    let requestId=0
    async function load(fresh = false) {
      const request=++requestId
      try {
        const payload = await fetchPublicBootstrap({ includeHidden: isAuthenticated, cacheBust: fresh })
        if (current && request===requestId) {
          if (candidateSnapshot) setSamples(payload.candidate_samples ?? {})
          setClients(payload.clients ?? [])
          setFailed(false)
        }
      } catch {
        if (current && request===requestId) setFailed(true)
      }
    }
    void load(retry > 0)
    const unsub = subscribePublicDataUpdated(() => void load(true))
    return () => {
      current = false
      unsub()
    }
  }, [retry, authLoading, isAuthenticated])
  const rows = useMemo(() => nodeRows(clients || [], snapshotReady ? liveData : null, samples), [clients, liveData, samples, snapshotReady])
  const row = rows.find((r) => r.c.uuid === uuid)
  if (new URLSearchParams(location.search).get('view') === 'websites') return <Websites />
  return (
    <>
      {!uuid && (
        <div className="sig-title">
          <h1>节点概览</h1>
          {!candidateSnapshot && (
            <div className="sig-stream-tools">
              <GlassPopover>
                <GlassPopoverTrigger>
                  <span className="sig-connection">
                    <i className={error || failed ? 'lost' : streaming ? '' : 'sync'} />
                    {error || failed ? '连接中断' : streaming && snapshotReady ? '实时更新' : '同步中'}
                    {liveData?.timestamp && (
                      <time>{new Date(liveData.timestamp).toLocaleTimeString('zh-CN', { hour12: false })}</time>
                    )}
                  </span>
                </GlassPopoverTrigger>
                <GlassPopoverContent over="edge" align="end">
                  <GlassPopoverTitle>{streaming ? '已连接实时推送' : '正在恢复实时连接'}</GlassPopoverTitle>
                  <GlassPopoverDescription>
                    {liveData?.timestamp
                      ? '上次更新于 ' + new Date(liveData.timestamp).toLocaleString('zh-CN')
                      : '正在等待探针数据'}
                  </GlassPopoverDescription>
                  <GlassPopoverClose
                    variant="solid"
                    onClick={() => {
                      refresh()
                      setRetry((n) => n + 1)
                    }}
                  >
                    刷新数据
                  </GlassPopoverClose>
                </GlassPopoverContent>
              </GlassPopover>
              <GlassButton
                size="lg"
                aria-label="刷新数据"
                className="w-12 !px-0"
                icon={<RefreshCw />}
                onClick={() => {
                  refresh()
                  setRetry((n) => n + 1)
                }}
              />
            </div>
          )}
        </div>
      )}
      {(error || failed) && (
        <div role="alert" className="sig-alert">
          <TriangleAlert size={17} />
          {clients ? '数据可能已过期，正在尝试恢复连接。' : '暂时无法读取节点。'}
          <GlassButton
            size="sm"
            onClick={() => {
              setRetry((n) => n + 1)
              refresh()
            }}
          >
            重新连接
          </GlassButton>
        </div>
      )}
      {!clients ? (
        !failed && <Empty>正在连接监控服务…</Empty>
      ) : uuid ? (
        row ? (
          <Detail row={row} rows={rows} />
        ) : (
          <>
            <GlassButton asChild icon={<ArrowLeft />}>
              <Link to="/">返回概览</Link>
            </GlassButton>
            <Empty>节点不存在或不可见</Empty>
          </>
        )
      ) : (
        <Nodes rows={rows} ready={snapshotReady || !!samples} />
      )}
    </>
  )
}
