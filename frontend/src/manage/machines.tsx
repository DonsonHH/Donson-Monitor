import { useState } from 'react'
import { Link, Route, Routes, useNavigate, useParams } from 'react-router-dom'
import { CheckCheck, Settings2, KeyRound, ArrowRight } from 'lucide-react'
import { GlassButton, GlassTabs } from '@/components/liquid-glass'
import { GlassDateReel } from '@/components/liquid-glass/glass-date-reel'
import { Checkbox } from '@/components/liquid-glass/controls/Checkbox'
import { toast } from '@/components/liquid-glass/glass-toast'
import { useStream, useReload } from '@/app/stream'
import { date, expiryDay, pathId, speedCap } from '@/app/format'
import { Back, CopyText, Empty, Icon, Loading, Rows, Section, mainButton } from '@/app/ui'
import type { Machine, TrafficMode } from '@/app/types'
import { MachineList, NodeSearch } from '@/monitor/lists'
import { NodeHistory, Readings, Specs } from '@/monitor/node'
import { NotFound } from '@/app/shell'
import { useAccess } from './auth'
import { Actions, CollectionHeader, EditTitle, Reorder, Secret } from './common'
import { Entry, NumberEntry, Choice, Notice, PickNodes, must } from './fields'

const listPath = '/admin/nodes'
const api = '/api/admin/nodes'
const GiB = 1024 ** 3
const nodePath = (id: string) => listPath + '/' + pathId(id)
function Enrollment({ machine, token, dismiss }: { machine: Machine; token: string; dismiss?: () => void }) {
  const [system, set] = useState('linux')
  const origin = location.origin
  const script =
    system === 'windows'
      ? `$env:MONITOR_SERVER = '${origin}'\n$env:MONITOR_TOKEN = Read-Host 'Token' -MaskInput\ntry {\n    .\\monitor-agent.exe --check-config\n    if ($LASTEXITCODE -eq 0) { .\\monitor-agent.exe }\n} finally {\n    Remove-Item -LiteralPath Env:MONITOR_TOKEN -ErrorAction SilentlyContinue\n}`
      : `(\n  export MONITOR_SERVER='${origin}'\n  read -rsp 'Token: ' MONITOR_TOKEN || exit 1\n  printf '\\n'\n  export MONITOR_TOKEN\n  ./monitor-agent --check-config && exec ./monitor-agent\n)`
  return (
    <section className="sheet stack enrollment">
      <h1>接入 {machine.name}</h1>
      <Secret
        title="节点密钥 · 只显示一次"
        value={token}
        after={<CopyText name="复制节点密钥" value={token} />}
      />
      <GlassTabs
        aria-label="运行系统"
        className="bg-slate-100 dark:bg-slate-800"
        value={system}
        onValueChange={set}
        options={[
          { value: 'linux', label: 'Bash' },
          { value: 'windows', label: 'PowerShell 7' },
        ]}
      />
      <p>在探针程序所在目录运行以下命令，按提示输入密钥。</p>
      <Secret title="启动探针" value={script} after={<CopyText name="复制启动命令" value={script} />} />
      <div>
        <GlassButton asChild material="tinted" className={mainButton} icon={<ArrowRight />}>
          <Link replace to={nodePath(machine.uuid)} onClick={dismiss}>
            查看节点
          </Link>
        </GlassButton>
      </div>
    </section>
  )
}
function Listing() {
  const rows = useStream((v) => v.list),
    roster = useStream((v) => v.roster),
    ready = useStream((v) => v.ready),
    error = useStream((v) => v.error),
    reload = useReload()
  const { write } = useAccess()
  const [mode, setMode] = useState<'list' | 'order' | 'batch'>('list'),
    [ids, select] = useState<string[]>([]),
    [hidden, hide] = useState('hide')
  const close = () => {
    setMode('list')
    select([])
  }
  if (!ready) return error ? <Empty error title={error} retry={reload} /> : <Loading />
  if (mode === 'order')
    return <Reorder items={rows.map((n) => ({ id: n.uuid, name: n.name }))} kind="nodes" done={close} />
  if (mode === 'batch')
    return (
      <section className="sheet stack">
        <h1>调整可见范围</h1>
        <div>
          <GlassTabs
            value={hidden}
            onValueChange={hide}
            aria-label="可见范围"
            className="bg-slate-100 dark:bg-slate-800"
            options={[
              { value: 'hide', label: '仅管理员' },
              { value: 'show', label: '公开' },
            ]}
          />
        </div>
        <PickNodes ids={ids} change={select} list={rows} />
        <Actions
          disabled={!ids.length}
          label={`应用到 ${ids.length} 台`}
          cancel={close}
          save={async () => {
            await write(api + '/visibility', 'POST', { uuids: ids, hidden: hidden === 'hide' })
            toast.success('可见范围已更新')
            close()
          }}
        />
      </section>
    )
  return (
    <section className="sheet collection">
      <CollectionHeader
        kind="nodes"
        title="节点"
        count={rows.length}
        reorder={() => setMode('order')}
        extra={
          rows.length ? (
            <Icon name="批量调整可见性" icon={<CheckCheck />} onClick={() => setMode('batch')} />
          ) : null
        }
      />
      {rows.length ? (
        <>
          <div className="site-tools">
            <NodeSearch nodes={roster} admin />
            <span>{rows.filter((n) => n.hidden).length} 个仅管理员可见</span>
          </div>
          <MachineList nodes={rows} admin />
        </>
      ) : (
        <Empty title="尚未添加节点" />
      )}
    </section>
  )
}
function toFields(n?: Machine) {
  return {
    name: n?.name || '',
    group: n?.group || '',
    region: n?.region || '',
    tags: n?.tags || '',
    remark: n?.remark || '',
    public_remark: n?.public_remark || '',
    hidden: n?.hidden ?? true,
    price: n?.price ?? 0,
    currency: n?.currency || '$',
    billing_cycle: n?.billing_cycle ?? 0,
    auto_renewal: n?.auto_renewal ?? false,
    expired_at: n?.expired_at ? expiryDay(n.expired_at) : null,
    traffic_limit: n?.traffic_limit ?? 0,
    traffic_limit_type: n?.traffic_limit_type ?? ('sum' as TrafficMode),
    traffic_reset_day: n?.traffic_reset_day ?? 1,
  }
}
function Editor({ node: n }: { node?: Machine }) {
  const [original] = useState(() => toFields(n)),
    [draft, set] = useState(original),
    [enrolled, show] = useState<{ client: Machine; token: string }>()
  const [tab, section] = useState('info'),
    [confirmed, confirm] = useState(false)
  const { write } = useAccess(),
    go = useNavigate()
  const edit =
    <K extends keyof typeof draft>(key: K) =>
    (value: (typeof draft)[K]) =>
      set((old) => ({ ...old, [key]: value }))
  const cap = speedCap(draft.traffic_limit_type)
  const [capValue, setCap] = useState(cap ? Number(cap[1]) : 100)
  const [capUnit, setUnit] = useState(cap?.[2] || 'Mbps')
  function bandwidth(value: number, unit: string) {
    setCap(value)
    setUnit(unit)
    set((old) => ({
      ...old,
      traffic_limit_type: `bandwidth:${Number.isFinite(value) ? value : 0}${unit}` as TrafficMode,
      traffic_limit: 0,
    }))
  }
  const previous = n ? nodePath(n.uuid) : listPath
  const modified = Object.entries(draft).filter(([k, v]) => v !== original[k as keyof typeof draft])
  const changedDay = !!n && draft.traffic_reset_day !== original.traffic_reset_day
  async function save() {
    must(draft.name.trim(), '请填写节点名称')
    must(
      [draft.traffic_limit, draft.traffic_reset_day, draft.billing_cycle].every(Number.isSafeInteger) &&
        Number.isFinite(draft.price),
      '请完整填写计费与流量数字',
    )
    must(!cap || (Number.isFinite(capValue) && capValue > 0 && capValue <= 9999999), '请填写有效的带宽上限')
    must(!changedDay || confirmed, '更改重置日会重算本期流量，请先确认')
    if (n) {
      await write(`${api}/${pathId(n.uuid)}`, 'PATCH', Object.fromEntries(modified))
      toast.success('节点已保存')
      go(previous, { replace: true })
    } else show(await write(api, 'POST', draft))
  }
  if (enrolled) return <Enrollment machine={enrolled.client} token={enrolled.token} />
  return (
    <div className="stack edit-width">
      <div>
        <Back to={previous} label={n?.name || '节点'} />
      </div>
      <section className="sheet stack">
        <div className="section-title">
          <h1>{n ? '编辑节点' : '添加节点'}</h1>
          <GlassTabs
            aria-label="节点信息"
            className="bg-slate-100 dark:bg-slate-800"
            options={[
              { value: 'info', label: '基本' },
              { value: 'usage', label: '流量' },
              { value: 'bill', label: '计费' },
            ]}
            value={tab}
            onValueChange={section}
          />
        </div>
        {tab === 'info' && (
          <div className="form-grid">
            <Entry label="节点名称" value={draft.name} onText={edit('name')} required maxLength={128} />
            <Entry
              label="所在地区"
              value={draft.region}
              onText={edit('region')}
              placeholder="如 SG"
              maxLength={128}
            />
            <Entry label="分组" value={draft.group} onText={edit('group')} maxLength={128} />
            <Entry
              label="标签"
              value={draft.tags}
              placeholder="用分号分隔"
              onText={edit('tags')}
              maxLength={1000}
            />
            <Entry
              label="公开备注"
              value={draft.public_remark}
              onText={edit('public_remark')}
              maxLength={1000}
            />
            <Entry label="私有备注" value={draft.remark} onText={edit('remark')} maxLength={1000} />
            <Checkbox checked={draft.hidden} onChange={edit('hidden')} label="仅管理员可见" />
          </div>
        )}
        {tab === 'usage' && (
          <div className="form-grid">
            <Choice
              label="流量统计"
              value={cap ? 'bandwidth' : draft.traffic_limit_type}
              onPick={(v) => {
                if (v === 'bandwidth') bandwidth(capValue, capUnit)
                else
                  set((old) => ({
                    ...old,
                    traffic_limit_type: v as TrafficMode,
                    traffic_limit: v === 'unlimited' ? 0 : old.traffic_limit,
                  }))
              }}
              options={[
                ['sum', '上下行合计'],
                ['up', '仅上传'],
                ['down', '仅下载'],
                ['max', '较大值'],
                ['min', '较小值'],
                ['unlimited', '不限量'],
                ['bandwidth', '仅限制带宽'],
              ]}
            />
            {cap ? (
              <>
                <NumberEntry
                  label="带宽上限"
                  value={capValue}
                  change={(v) => bandwidth(v, capUnit)}
                  min={0.000001}
                  max={9999999}
                  step={0.01}
                />
                <Choice
                  label="带宽单位"
                  value={capUnit}
                  onPick={(v) => bandwidth(capValue, v)}
                  options={['Mbps', 'Gbps']}
                />
              </>
            ) : (
              draft.traffic_limit_type !== 'unlimited' && (
                <NumberEntry
                  label="流量额度 (GiB)"
                  min={0}
                  max={8388607}
                  step={0.01}
                  value={draft.traffic_limit / GiB}
                  change={(v) => edit('traffic_limit')(Math.round(v * GiB))}
                  hint="0 表示未设额度"
                />
              )
            )}
            <NumberEntry
              label="每月重置日"
              value={draft.traffic_reset_day}
              min={1}
              max={31}
              change={(v) => {
                confirm(false)
                edit('traffic_reset_day')(v)
              }}
            />
            {changedDay && <Checkbox label="确认重算本期流量" checked={confirmed} onChange={confirm} />}
          </div>
        )}
        {tab === 'bill' && (
          <div className="form-grid">
            <NumberEntry
              label="价格"
              value={draft.price}
              min={-1}
              max={1000000000}
              step={0.01}
              hint="0 隐藏价格，-1 显示免费"
              change={edit('price')}
            />
            <Entry label="货币符号" value={draft.currency} onText={edit('currency')} maxLength={16} />
            <NumberEntry
              label="计费周期（天）"
              value={draft.billing_cycle}
              min={-1}
              max={32767}
              change={edit('billing_cycle')}
            />
            <div className="stack">
              <Checkbox label="自动续费" checked={draft.auto_renewal} onChange={edit('auto_renewal')} />
              <Checkbox
                label="设置到期日"
                checked={!!draft.expired_at}
                onChange={(v) => edit('expired_at')(v ? expiryDay(Date.now() + 30 * 86400e3) : null)}
              />
            </div>
            {draft.expired_at && (
              <div className="span">
                <GlassDateReel
                  aria-label="到期日"
                  locale="zh-CN"
                  mode="date"
                  value={draft.expired_at}
                  onValueChange={(v) => {
                    if (v) edit('expired_at')(v)
                  }}
                />
              </div>
            )}
          </div>
        )}
        <Actions
          save={save}
          disabled={!!n && !modified.length}
          label={n ? '保存' : '创建节点'}
          cancel={() => go(previous)}
        />
      </section>
    </div>
  )
}
function Single({ edit = false }: { edit?: boolean }) {
  const { id = '' } = useParams(),
    { write } = useAccess(),
    go = useNavigate()
  const [access, connect] = useState<string>()
  const n = useStream((v) => (edit ? v.roster : v.list).find((node) => node.uuid === id)),
    ready = useStream((v) => v.ready),
    error = useStream((v) => v.error),
    reload = useReload()
  const [key, reset] = useState(0)
  const target = api + '/' + pathId(id)
  if (!n) return ready || error ? <Empty error title={error || '节点不存在'} retry={reload} /> : <Loading />
  if (edit) return <Editor key={id} node={n} />
  if (access) return <Enrollment machine={n} token={access} dismiss={() => connect(undefined)} />
  return (
    <div className="stack">
      <EditTitle label="节点" to={listPath}>
        <GlassButton asChild className={mainButton} material="tinted" icon={<Settings2 />}>
          <Link to={nodePath(n.uuid) + '/edit'}>编辑</Link>
        </GlassButton>
      </EditTitle>
      <div className="columns">
        <div className="stack">
          <section className="sheet">
            <Readings node={n} />
          </section>
          <NodeHistory key={key + id} id={id} admin />
          <Section title="节点维护">
            <div className="inline-actions">
              <Notice
                title="清除节点历史？"
                detail="该节点已记录的资源与连通性样本将被删除。"
                confirm="清除历史"
                action={async () => {
                  await write(target + '/history', 'DELETE')
                  reset((k) => k + 1)
                  toast.success('已清除节点历史')
                }}
              />
              <Notice
                title={`移除 ${n.name}？`}
                detail="节点、关联样本与检查分配将被移除，现有密钥会失效。"
                confirm="移除节点"
                action={async () => {
                  await write(target, 'DELETE')
                  go(listPath, { replace: true })
                  toast.success('已移除节点')
                }}
              />
            </div>
          </Section>
        </div>
        <div className="stack">
          <Section title="接入信息">
            <Rows
              rows={[
                ['可见范围', n.hidden ? '仅管理员' : '公开'],
                ['IPv4', n.ipv4],
                ['IPv6', n.ipv6],
                ['私有备注', n.remark],
                ['最近使用', date(n.token_last_used_at)],
                ['密钥更新', date(n.token_rotated_at)],
              ]}
            />
            <div className="mt-4">
              <Notice
                title="轮换节点密钥？"
                detail="原密钥将立即失效。请将新密钥同步到这台机器上的探针。"
                confirm="轮换密钥"
                action={async () =>
                  connect((await write<{ token: string }>(target + '/rotate', 'POST')).token)
                }
              >
                <KeyRound /> 轮换密钥
              </Notice>
            </div>
          </Section>
          <Specs node={n} />
        </div>
      </div>
    </div>
  )
}
export default function Machines() {
  const id = useParams()['*']
  return (
    <Routes key={id}>
      <Route index element={<Listing />} />
      <Route path="new" element={<Editor />} />
      <Route path=":id" element={<Single />} />
      <Route path=":id/edit" element={<Single edit />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  )
}
