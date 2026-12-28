import { useMemo, useState } from 'react'
import { useParams } from 'react-router-dom'
import { ArrowDown, ArrowUp } from 'lucide-react'
import { GlassTabs } from '@/components/liquid-glass'
import { Back, Empty, ErrorLine, Hours, Loading, Rows, Section, Stat, State } from '@/app/ui'
import {
  bytes,
  date,
  duration,
  ms,
  num,
  pathId,
  pct,
  period,
  portion,
  price,
  quotaUsage,
  speed,
  speedCap,
  state,
  temperature,
  valid,
} from '@/app/format'
import { Plot, metricBlue, metricTeal, decimal, type Line } from '@/app/plot'
import { useStream } from '@/app/stream'
import { useResource } from '@/app/api'
import type { History, Machine, Sample, Series } from '@/app/types'
import { MachineFacts, NodeMark } from './lists'

type Metric = 'cpu' | 'traffic' | 'disk' | 'temp'
const metrics: { value: Metric; label: string }[] = [
  { value: 'cpu', label: '负载' },
  { value: 'traffic', label: '网络' },
  { value: 'disk', label: '磁盘' },
  { value: 'temp', label: '温度' },
]
const line = (name: string, format: Line['format'], second = false) => ({
  name,
  format,
  color: second ? metricTeal : metricBlue,
})
const series: {
  [key in Metric]: {
    lines: [Line, Line?]
    ceiling?: number
    read: (m: Sample) => [number | null, (number | null)?]
  }
} = {
  cpu: {
    lines: [line('CPU', pct), line('内存', pct, true)],
    read: (m) => [m.cpu, portion(m.ram, m.ram_total)],
    ceiling: 100,
  },
  traffic: { lines: [line('下载', speed), line('上传', speed, true)], read: (m) => [m.net_in, m.net_out] },
  disk: {
    lines: [line('磁盘', pct), line('交换空间', pct, true)],
    read: (m) => [portion(m.disk, m.disk_total), portion(m.swap, m.swap_total)],
    ceiling: 100,
  },
  temp: { lines: [line('温度', temperature)], read: (m) => [m.temp] },
}
export function PingGraph({
  data,
  hours,
  until = Date.now(),
}: {
  data: Series
  hours: number
  until?: number
}) {
  const points = useMemo(
    () =>
      data.points.map((p) => ({
        time: p.time,
        y: p.value < 0 ? null : p.value,
        note: p.value < 0 ? '未收到响应' : undefined,
      })),
    [data],
  )
  return (
    <>
      <div className="legend">
        <span>平均 {ms(data.mean_ms)}</span>
        <span>丢包 {data.count ? pct((100 * data.lost) / data.count) : '—'}</span>
        <span>{num(data.count)} 次</span>
      </div>
      {data.count > 0 && data.lost === data.count ? (
        <Empty error title="这段时间全部丢包" hint="没有收到可用于计算延迟的响应" />
      ) : (
        <Plot label="连通性延迟" points={points} until={until} hours={hours} lines={[line('延迟', ms)]} />
      )}
    </>
  )
}
export function NodeHistory({ id, admin = false }: { id: string; admin?: boolean }) {
  const [hours, setHours] = useState(6),
    [metric, change] = useState<Metric>('cpu'),
    [ping, setPing] = useState('')
  const history = useResource<History>(
    `/api/${admin ? 'admin' : 'public'}/nodes/${pathId(id)}/history?hours=${hours}`,
    60000,
  )
  const plot = series[metric]
  const points = useMemo(
    () =>
      history.value?.samples.map((m) => {
        const [y, other] = plot.read(m)
        return { time: m.time, y, other }
      }) || [],
    [history.value, plot],
  )
  const frozen = useStream((v) => v.frozen)
  const until = useMemo(() => (frozen ? Date.parse(frozen) : Date.now()), [history.value, frozen])
  const pings = history.value?.pings || []
  const selected = pings.find((p) => String(p.id) === ping) || pings[0]
  return (
    <>
      <Section title="历史趋势" extra={<Hours value={hours} change={setHours} />} className="history-chart">
        <div className="chart-tools">
          <GlassTabs
            aria-label="指标"
            value={metric}
            onValueChange={change}
            options={metrics}
            className="bg-slate-100 dark:bg-slate-800"
          />
          <div className="legend">
            {plot.lines.map(
              (l) =>
                l && (
                  <span key={l.name}>
                    <i style={{ background: l.color }} />
                    {l.name}
                  </span>
                ),
            )}
          </div>
        </div>
        <ErrorLine message={history.error} retry={history.refresh} />
        {history.value ? (
          <Plot
            points={points}
            lines={plot.lines}
            hours={hours}
            until={until}
            ceiling={plot.ceiling}
            label="节点历史趋势"
          />
        ) : (
          !history.error && <Loading />
        )}
      </Section>
      {selected && (
        <Section title="连通性" className="history-chart">
          <div className="clip-x">
            <GlassTabs
              value={String(selected.id)}
              aria-label="检查线路"
              className="bg-slate-100 dark:bg-slate-800"
              options={pings.map((p) => ({ value: String(p.id), label: p.name }))}
              onValueChange={setPing}
            />
          </div>
          <PingGraph data={selected} hours={hours} until={until} />
        </Section>
      )}
    </>
  )
}
export function Readings({ node: n }: { node: Machine }) {
  const m = n.latest
  const ready = useStream((v) => v.state === 'live' || v.state === 'polling') && n.status === 'online'
  return (
    <>
      <div className="section-title">
        <div className="entity">
          <NodeMark node={n} />
          <h1>{n.name || '未命名节点'}</h1>
        </div>
        <State
          label={ready ? state(n)[0] : n.status === 'offline' ? '离线' : '最近采样'}
          tone={ready ? state(n)[1] : 'mute'}
        />
      </div>
      <MachineFacts node={n} />
      {!m ? (
        <Empty title="还没有采样" />
      ) : (
        <dl className="reading-grid">
          <Stat label="CPU">{pct(m.cpu)}</Stat>
          <Stat label="内存">{pct(portion(m.ram, m.ram_total))}</Stat>
          <Stat label="磁盘">{pct(portion(m.disk, m.disk_total))}</Stat>
          <Stat label="本期流量">{bytes(period(n))}</Stat>
        </dl>
      )}
    </>
  )
}
export function Specs({ node: n }: { node: Machine }) {
  const m = n.latest,
    cost = price(n)
  const rows: [string, string][] = [
    ['处理器', n.cpu_name],
    ['系统', n.os],
    ['架构', n.arch],
    ['内核', n.kernel_version],
    ['虚拟化', n.virtualization],
    ['探针版本', n.version],
  ]
  const traffic: [string, string][] = [
    ['本期上传', bytes(m?.net_total_up)],
    ['本期下载', bytes(m?.net_total_down)],
    ['重置日期', `每月 ${n.traffic_reset_day || 1} 日`],
  ]
  const cap = speedCap(n.traffic_limit_type)
  if (cap) traffic.push(['带宽上限', `${cap[1]} ${cap[2]}`], ['流量额度', '不限量'])
  else if (n.traffic_limit_type === 'unlimited') traffic.push(['流量额度', '不限量'])
  else if (n.traffic_limit > 0) {
    const modes: Record<string, string> = {
      sum: '上下行合计',
      up: '仅上传',
      down: '仅下载',
      max: '较大值',
      min: '较小值',
    }
    traffic.push(
      ['已用额度', `${bytes(quotaUsage(n))} / ${bytes(n.traffic_limit)}`],
      ['统计方式', modes[n.traffic_limit_type] || '上下行合计'],
    )
  }
  if (cost) traffic.push(['价格', cost])
  if (n.expired_at)
    traffic.push(['到期日', date(n.expired_at, 'date')], ['续费', n.auto_renewal ? '自动' : '手动'])
  return (
    <>
      <Section title="最近采样" extra={<time className="muted">{date(m?.time)}</time>}>
        <div className="detail-rates">
          <span>
            <ArrowDown />
            {speed(m?.net_in)}
          </span>
          <span>
            <ArrowUp />
            {speed(m?.net_out)}
          </span>
        </div>
        <Rows
          rows={[
            ['运行时间', duration(m?.uptime)],
            ['系统负载', decimal(m?.load)],
            ['温度', temperature(m?.temp)],
            ['进程', num(m?.process_count)],
            ['TCP / UDP', num(m?.connections) + ' / ' + num(m?.connections_udp)],
            ['内存', `${bytes(m?.ram)} / ${bytes(m?.ram_total ?? n.mem_total)}`],
            ['磁盘', `${bytes(m?.disk)} / ${bytes(m?.disk_total ?? n.disk_total)}`],
            ...(m?.disk_sampled_at ? [['磁盘采样', date(m.disk_sampled_at)] as [string, string]] : []),
            ...(m?.swap_total
              ? [['交换空间', `${bytes(m.swap)} / ${bytes(m.swap_total)}`] as [string, string]]
              : []),
          ]}
        />
      </Section>
      <Section title="流量周期">
        <Rows rows={traffic} />
      </Section>
      <Section title="系统信息">
        <Rows rows={rows.filter(([, v]) => !!v)} />
        {n.tags && <p className="muted wrap-anywhere">{n.tags.split(';').join(' · ')}</p>}
      </Section>
      {n.gpu_name || m?.gpus?.length || (valid(m?.gpu) && m.gpu > 0) ? (
        <Section title="图形处理器">
          {m?.gpus?.length ? (
            m.gpus.map((gpu, i) => (
              <Rows
                key={i}
                rows={[
                  [gpu.device_name || `GPU ${i + 1}`, pct(gpu.utilization)],
                  ['显存', bytes(gpu.mem_used) + ' / ' + bytes(gpu.mem_total)],
                  ['温度', temperature(gpu.temperature)],
                ]}
              />
            ))
          ) : (
            <Rows rows={[[n.gpu_name || '使用率', pct(m?.gpu)]]} />
          )}
        </Section>
      ) : null}
    </>
  )
}
export default function NodeDetail() {
  const id = useParams().id || ''
  const n = useStream((v) => v.list.find((n) => n.uuid === id)),
    ready = useStream((s) => s.ready),
    error = useStream((s) => s.error)
  return (
    <div className="stack">
      <div>
        <Back to="/nodes" label="节点" />
      </div>
      {n ? (
        <div className="columns">
          <div className="stack">
            <section className="sheet">
              <Readings node={n} />
            </section>
            <NodeHistory key={id} id={id} />
          </div>
          <div className="stack">
            <Specs node={n} />
          </div>
        </div>
      ) : ready || error ? (
        <Empty error title={error || '节点不存在或未公开'} />
      ) : (
        <Loading />
      )}
    </div>
  )
}
