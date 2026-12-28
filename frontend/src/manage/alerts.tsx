import { useState } from 'react'
import { Link, Route, Routes, useNavigate, useParams } from 'react-router-dom'
import { BellRing, ChevronRight, Plus } from 'lucide-react'
import { GlassButton, GlassTabs } from '@/components/liquid-glass'
import { RangeSlider } from '@/components/liquid-glass/controls/RangeSlider'
import { Checkbox } from '@/components/liquid-glass/controls/Checkbox'
import { toast } from '@/components/liquid-glass/glass-toast'
import { useResource } from '@/app/api'
import { useStream } from '@/app/stream'
import { Apply, Empty, Loading, Back, State, mainButton } from '@/app/ui'
import { date, num, pct } from '@/app/format'
import type { Alerts, LoadRule, Machine } from '@/app/types'
import { useAccess } from './auth'
import { Choice, Entry, NumberEntry, Notice, PickNodes, must } from './fields'
import { Actions } from './common'
import { SettingsForm } from './preferences'
import { NotFound } from '@/app/shell'
const path = '/admin/alerts',
  api = '/api/admin/alerts'
const metrics: Record<string, string> = {
  cpu: 'CPU',
  ram: '内存',
  disk: '磁盘',
  load: '系统负载',
  temp: '温度',
}
const units: Record<string, string> = { cpu: '%', ram: '%', disk: '%', load: '', temp: ' °C' }
function NodeRules({ data, kind, save }: { data: Alerts; kind: 'offline' | 'expiry'; save: () => void }) {
  const nodes = useStream((v) => v.roster),
    ready = useStream((v) => v.ready),
    offline = kind === 'offline'
  const [focus, set] = useState('')
  const selected = nodes.find((n) => n.uuid === focus) || nodes[0]
  if (!ready) return <Loading />
  if (!selected) return <Empty title="尚未添加节点" />
  const items = data[kind],
    enabled = new Set(items.filter((r) => r.enable).map((r) => r.client))
  return (
    <div className="columns rules-layout">
      <section className="sheet stack">
        <h1>{offline ? '节点离线' : '到期提醒'}</h1>
        <Choice
          label="节点"
          value={selected.uuid}
          onPick={set}
          options={nodes.map((n) => [n.uuid, n.name])}
          search={nodes.length > 8 ? '搜索节点' : undefined}
        />
        <NodeRule key={selected.uuid} node={selected} data={data} kind={kind} save={save} />
      </section>
      <section className="sheet">
        <div className="section-title">
          <h2>
            已启用 <em>{enabled.size}</em>
          </h2>
        </div>
        {enabled.size ? (
          nodes
            .filter((n) => enabled.has(n.uuid))
            .map((n) => (
              <div className="overview-rule" key={n.uuid}>
                <strong>{n.name}</strong>
                <State
                  tone="good"
                  label={
                    offline
                      ? `${data.offline.find((r) => r.client === n.uuid)?.grace_period} 秒`
                      : `提前 ${data.expiry.find((r) => r.client === n.uuid)?.advance_days} 天`
                  }
                />
              </div>
            ))
        ) : (
          <Empty title="暂无启用的规则" />
        )}
      </section>
    </div>
  )
}
function NodeRule({
  node,
  data,
  kind,
  save,
}: {
  node: Machine
  data: Alerts
  kind: 'offline' | 'expiry'
  save: () => void
}) {
  const rule = data[kind].find((r) => r.client === node.uuid),
    offline = kind === 'offline'
  const [enabled, toggle] = useState(rule?.enable ?? false),
    [amount, change] = useState(
      rule ? ('grace_period' in rule ? rule.grace_period : rule.advance_days) : offline ? 360 : 7,
    )
  const { write } = useAccess()
  async function commit() {
    must(Number.isSafeInteger(amount), '请核对时间')
    await write(api + '/' + kind, 'PUT', {
      items: [{ client: node.uuid, enable: enabled, [offline ? 'grace_period' : 'advance_days']: amount }],
    })
    toast.success('规则已保存')
    save()
  }
  return (
    <>
      <Checkbox label={offline ? '离线时通知' : '到期前通知'} checked={enabled} onChange={toggle} />
      {enabled && (
        <NumberEntry
          label={offline ? '离线宽限（秒）' : '提前天数'}
          min={offline ? 30 : 1}
          max={offline ? 86400 : 365}
          value={amount}
          change={change}
        />
      )}
      {!offline && (
        <span className="muted">
          {node.expired_at ? '到期日 ' + date(node.expired_at, 'date') : '该节点暂未设置到期日'}
        </span>
      )}
      {rule?.last_notified && <span className="muted">上次通知 {date(rule.last_notified)}</span>}
      <div className="form-actions">
        <Apply action={commit}>保存规则</Apply>
      </div>
    </>
  )
}
function LoadForm({ item }: { item?: LoadRule }) {
  const { write } = useAccess(),
    go = useNavigate(),
    list = useStream((s) => s.roster)
  const [name, setName] = useState(item?.name || ''),
    [metric, setMetric] = useState(item?.metric || 'cpu'),
    [threshold, change] = useState(item?.threshold ?? 80),
    [ratio, adjust] = useState((item?.ratio ?? 0.8) * 100),
    [minutes, setMinutes] = useState(item?.interval_min ?? 15),
    [ids, pick] = useState(item?.clients || []),
    [all, assign] = useState(!item?.clients.length)
  const target = api + '/load' + (item ? '/' + item.id : '')
  const back = () => go(path + '/load', { replace: true })
  async function save() {
    must(name.trim(), '请填写规则名')
    must(all || ids.length, '请指定生效节点')
    await write(target, item ? 'PATCH' : 'POST', {
      name,
      metric,
      threshold,
      interval_min: minutes,
      ratio: ratio / 100,
      clients: all ? [] : ids,
    })
    toast.success('负载规则已保存')
    back()
  }
  return (
    <section className="sheet stack">
      <h1>{item ? '编辑' : '添加'}负载规则</h1>
      <div className="form-grid">
        <Entry label="规则名称" value={name} onText={setName} required />
        <Choice label="指标" options={Object.entries(metrics)} value={metric} onPick={setMetric} />
        <NumberEntry
          label={`阈值${units[metric] ? '（' + units[metric].trim() + '）' : ''}`}
          value={threshold}
          change={change}
          min={0.01}
          max={['load', 'temp'].includes(metric) ? 100000 : 100}
          step={0.01}
        />
        <NumberEntry label="统计窗口（分钟）" value={minutes} min={1} max={1440} change={setMinutes} />
        <RangeSlider
          label="超限样本占比 (%)"
          value={ratio}
          onChange={adjust}
          min={1}
          max={100}
          step={1}
          startIcon="none"
          endIcon="none"
        />
        <Checkbox label="全部节点" checked={all} onChange={assign} />
      </div>
      {!all && <PickNodes list={list} ids={ids} change={pick} />}
      <Actions save={save} cancel={back} />
      {item && (
        <div>
          <Notice
            title="移除负载规则？"
            detail="该规则将停止判断超限情况。"
            confirm="移除规则"
            action={async () => {
              await write(target, 'DELETE')
              back()
              toast.success('已移除规则')
            }}
          />
        </div>
      )}
    </section>
  )
}
function Rules({ kind, edit }: { kind: 'offline' | 'expiry' | 'load'; edit?: string }) {
  const { value, error, refresh } = useResource<Alerts>(api)
  if (error) return <Empty error title={error} retry={refresh} />
  if (!value) return <Loading />
  if (kind !== 'load') return <NodeRules kind={kind} data={value} save={refresh} />
  if (edit) {
    const item = value.load.find((r) => String(r.id) === edit)
    return edit === 'new' || item ? <LoadForm item={item} /> : <NotFound />
  }
  return (
    <section className="sheet">
      <div className="section-title">
        <h1>
          负载规则 <em>{value.load.length}</em>
        </h1>
        <GlassButton asChild material="tinted" icon={<Plus />} className={mainButton}>
          <Link to={path + '/load/new'}>添加规则</Link>
        </GlassButton>
      </div>
      {value.load.length ? (
        value.load.map((r) => (
          <Link key={r.id} className="record" to={path + '/load/' + r.id}>
            <span className="site-mark">
              <BellRing />
            </span>
            <div>
              <strong>{r.name}</strong>
              <small>
                {metrics[r.metric] || r.metric} ≥ {num(r.threshold, 2)}
                {units[r.metric]} · {r.interval_min} 分钟内 {pct(r.ratio * 100)} 样本
              </small>
            </div>
            <span>{r.clients.length ? r.clients.length + ' 台节点' : '全部节点'}</span>
            <ChevronRight />
          </Link>
        ))
      ) : (
        <Empty title="没有负载规则" />
      )}
    </section>
  )
}
export default function AlertArea() {
  const go = useNavigate(),
    tail = useParams()['*'] || '',
    section = tail.split('/')[0] || 'channels',
    edit = tail.split('/')[1]
  return (
    <div className="stack edit-width">
      <div className="clip-x">
        {edit ? (
          <Back to={path + '/load'} label="负载规则" />
        ) : (
          <GlassTabs
            aria-label="告警设置"
            className="bg-white dark:bg-slate-800"
            options={[
              { value: 'channels', label: '渠道' },
              { value: 'offline', label: '离线' },
              { value: 'expiry', label: '到期' },
              { value: 'load', label: '负载' },
            ]}
            value={section}
            onValueChange={(v) => go(path + '/' + v)}
          />
        )}
      </div>
      <Routes key={tail}>
        <Route index element={<SettingsForm page="channels" />} />
        <Route path="channels" element={<SettingsForm page="channels" />} />
        <Route path="offline" element={<Rules kind="offline" />} />
        <Route path="expiry" element={<Rules kind="expiry" />} />
        <Route path="load" element={<Rules kind="load" />} />
        <Route path="load/:id" element={<Rules kind="load" edit={edit} />} />
        <Route path="*" element={<NotFound />} />
      </Routes>
    </div>
  )
}
