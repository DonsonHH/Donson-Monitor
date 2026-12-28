import { useState } from 'react'
import { Link, Routes, Route, useParams, useNavigate } from 'react-router-dom'
import { Globe2, Settings2 } from 'lucide-react'
import { GlassTabs, GlassButton } from '@/components/liquid-glass'
import { GlassSearch } from '@/components/liquid-glass/glass-search'
import { Switch } from '@/components/liquid-glass/controls/Switch'
import { Checkbox } from '@/components/liquid-glass/controls/Checkbox'
import { toast } from '@/components/liquid-glass/glass-toast'
import { useResource, describe, ApiError } from '@/app/api'
import { useStream } from '@/app/stream'
import { Apply, Back, Empty, ErrorLine, Loading, Section, Rows, mainButton, soft } from '@/app/ui'
import { NotFound } from '@/app/shell'
import type { Sites, ManagedSite, Check } from '@/app/types'
import { SiteFacts, CheckLog } from '@/monitor/website'
import { WebsiteRow } from '@/monitor/lists'
import { useAccess } from './auth'
import { Entry, NumberEntry, Choice, Notice, PickNodes, must } from './fields'
import { Actions, CollectionHeader, EditTitle, Reorder } from './common'

const api = '/api/admin/websites',
  base = '/admin/sites'
const modeNames = { off: '本地直检', country_auto: '按地区自动分配', selected: '指定探针' }
function assignmentWarning(site: ManagedSite) {
  const assignment = site.probe_assignment
  if (!assignment) return
  const { assigned, limited } = assignment
  if (
    !limited &&
    assigned &&
    (site.agent_probe_mode !== 'selected' || assigned === site.agent_probe_clients.length)
  )
    return
  return {
    label: assigned ? '部分探针未分配' : '未分配探针',
    detail: limited
      ? `已分配 ${assigned} 个探针，另有 ${limited} 个已满。每个探针最多检查 20 个网站，请调整网站顺序或改选探针。`
      : '当前目标或所选节点不可用，请检查地址和探针设置。',
  }
}
function Listing() {
  const { value, error, refresh } = useResource<Sites<ManagedSite>>(api, 60000)
  const [ordering, order] = useState(false),
    go = useNavigate()
  const rows = value?.websites || []
  if (!value) return error ? <Empty error title={error} retry={refresh} /> : <Loading />
  if (ordering)
    return (
      <Reorder
        items={rows}
        kind="sites"
        done={(v) => {
          order(false)
          if (v) refresh()
        }}
      />
    )
  return (
    <section className="sheet collection">
      <CollectionHeader kind="sites" title="网站" count={rows.length} reorder={() => order(true)} />
      <ErrorLine message={error} retry={refresh} />
      {rows.length ? (
        <>
          <div className="site-tools">
            <GlassSearch
              label="搜索网站"
              className="w-full rounded-full bg-slate-100 dark:bg-slate-700"
              placeholder="网站名称"
              material="tinted"
              empty="没有匹配的网站"
              layers={[
                {
                  value: 'sites',
                  label: '网站',
                  icon: <Globe2 />,
                  items: rows.map((s) => ({
                    value: String(s.id),
                    label: s.name,
                    description: s.hidden ? '仅管理员可见' : s.hide_url ? '已隐藏域名' : s.method,
                  })),
                },
              ]}
              onAction={(i) => go(base + '/' + i.value)}
            />
            <span>{rows.filter((s) => s.enabled).length} 项监测中</span>
          </div>
          {rows.map((s) => (
            <WebsiteRow key={s.id} site={s} admin warning={assignmentWarning(s)?.label} />
          ))}
        </>
      ) : (
        <Empty title="尚未添加网站" />
      )}
    </section>
  )
}
function configuration(s?: ManagedSite) {
  return {
    name: s?.name ?? '',
    url: s?.url ?? '',
    method: s?.method ?? 'GET',
    enabled: s?.enabled ?? true,
    hidden: s?.hidden ?? true,
    hide_url: s?.hide_url ?? true,
    expected_status_min: s?.expected_status_min ?? 200,
    expected_status_max: s?.expected_status_max ?? 399,
    interval_sec: s?.interval_sec ?? 120,
    timeout_sec: s?.timeout_sec ?? 10,
    grace_period_sec: s?.grace_period_sec ?? 180,
    agent_probe_mode: s?.agent_probe_mode ?? 'off',
    agent_probe_clients: s?.agent_probe_clients ?? [],
    agent_probe_limit: s?.agent_probe_limit ?? 3,
    agent_probe_status_enabled: s?.agent_probe_status_enabled ?? true,
  }
}
function Editor({ site }: { site?: ManagedSite }) {
  const [original] = useState(() => configuration(site)),
    [draft, set] = useState(original),
    [section, choose] = useState('target')
  const { write } = useAccess(),
    go = useNavigate(),
    nodes = useStream((v) => v.roster)
  const previous = site ? `${base}/${site.id}` : base
  const edit =
    <T extends keyof typeof draft>(k: T) =>
    (v: (typeof draft)[T]) =>
      set((s) => ({ ...s, [k]: v }))
  const [warning, setWarning] = useState('')
  const modified = Object.entries(draft).filter(([k, v]) => v !== original[k as keyof typeof draft])
  async function save() {
    must(draft.name.trim() && draft.url.trim(), '请填写网站名称和目标')
    must(draft.agent_probe_mode !== 'selected' || draft.agent_probe_clients.length, '请先选择执行节点')
    try {
      const result = site
        ? await write<ManagedSite>(`${api}/${site.id}`, 'PATCH', {
            ...Object.fromEntries(modified),
            config_revision: site.config_revision,
          })
        : await write<ManagedSite>(api, 'POST', draft)
      toast.success(site ? '监测配置已保存' : '已添加网站')
      go(`${base}/${result.id}`, { replace: true })
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) setWarning('配置已更改，请返回详情后再编辑。')
      throw error
    }
  }
  return (
    <div className="stack edit-width">
      <div>
        <Back to={previous} label="网站" />
      </div>
      <section className="sheet stack">
        <div className="section-title">
          <h1>{site ? '编辑网站' : '添加网站'}</h1>
          <GlassTabs
            aria-label="监测配置"
            className="bg-slate-100 dark:bg-slate-800"
            options={[
              { value: 'target', label: '目标' },
              { value: 'policy', label: '判定' },
              { value: 'agents', label: '探针' },
            ]}
            value={section}
            onValueChange={choose}
          />
        </div>
        <ErrorLine message={warning} />
        {section === 'target' && (
          <div className="form-grid">
            <Entry label="网站名称" value={draft.name} onText={edit('name')} maxLength={128} required />
            <Choice
              label="请求方式"
              options={['GET', 'HEAD', 'TCP']}
              value={draft.method}
              onPick={(v) => edit('method')(v as ManagedSite['method'])}
            />
            <div className="span">
              <Entry
                label="目标地址"
                type="url"
                value={draft.url}
                onText={edit('url')}
                autoCapitalize="none"
                spellCheck={false}
                autoComplete="off"
                placeholder={draft.method === 'TCP' ? 'tcp://example.org:443' : 'https://example.org/health'}
                required
              />
            </div>
            <Checkbox label="启用监测" checked={draft.enabled} onChange={edit('enabled')} />
            <Checkbox label="仅管理员可见" checked={draft.hidden} onChange={edit('hidden')} />
            {!draft.hidden && draft.method !== 'TCP' && (
              <Checkbox label="隐藏域名" checked={draft.hide_url} onChange={edit('hide_url')} />
            )}
            {site && site.url !== draft.url && (
              <p className="muted span">保存新地址后，原地址的检查会转入过往记录。</p>
            )}
          </div>
        )}
        {section === 'policy' && (
          <div className="form-grid">
            <NumberEntry
              label="检查间隔（秒）"
              value={draft.interval_sec}
              min={60}
              max={86400}
              change={edit('interval_sec')}
              hint="本地调度每 120 秒检查到期项目"
            />
            <NumberEntry
              label="请求超时（秒）"
              value={draft.timeout_sec}
              min={1}
              max={30}
              change={edit('timeout_sec')}
            />
            {draft.method !== 'TCP' && (
              <>
                <NumberEntry
                  label="最低成功状态码"
                  value={draft.expected_status_min}
                  min={100}
                  max={599}
                  change={edit('expected_status_min')}
                />
                <NumberEntry
                  label="最高成功状态码"
                  value={draft.expected_status_max}
                  min={100}
                  max={599}
                  change={edit('expected_status_max')}
                />
              </>
            )}
            <NumberEntry
              label="故障宽限期（秒）"
              value={draft.grace_period_sec}
              min={30}
              max={86400}
              change={edit('grace_period_sec')}
            />
          </div>
        )}
        {section === 'agents' && (
          <div className="form-grid">
            <Choice
              value={draft.agent_probe_mode}
              onPick={(v) => edit('agent_probe_mode')(v as ManagedSite['agent_probe_mode'])}
              label="检查位置"
              options={Object.entries(modeNames)}
            />
            {draft.agent_probe_mode === 'country_auto' && (
              <NumberEntry
                label="候选节点上限"
                value={draft.agent_probe_limit}
                min={1}
                max={10}
                change={edit('agent_probe_limit')}
              />
            )}
            {draft.agent_probe_mode === 'selected' && (
              <div className="span">
                <PickNodes
                  list={nodes}
                  ids={draft.agent_probe_clients}
                  change={edit('agent_probe_clients')}
                />
              </div>
            )}
            {draft.agent_probe_mode !== 'off' && (
              <div className="span">
                <Checkbox
                  label="将远端检查用于状态判定"
                  checked={draft.agent_probe_status_enabled}
                  onChange={edit('agent_probe_status_enabled')}
                />
              </div>
            )}
          </div>
        )}
        <Actions
          cancel={() => go(previous)}
          disabled={!!site && !modified.length}
          save={save}
          label={site ? '保存' : '添加监测'}
        />
      </section>
    </div>
  )
}
function Archive({ id }: { id: number }) {
  const [pages, set] = useState<(string | null)[]>([null])
  const cursor = pages.at(-1),
    { value, error, refresh } = useResource<{ checks: Check[]; next: string | null }>(
      `${api}/${id}/history${cursor ? '?before=' + encodeURIComponent(cursor) : ''}`,
    )
  return (
    <>
      <ErrorLine message={error} retry={refresh} />
      {value ? (
        <>
          <CheckLog checks={value.checks} />
          <div className="inline-actions">
            {pages.length > 1 && (
              <GlassButton className={soft} material="tinted" onClick={() => set((x) => x.slice(0, -1))}>
                上一页
              </GlassButton>
            )}
            {value.next && (
              <GlassButton className={soft} material="tinted" onClick={() => set((x) => [...x, value.next])}>
                下一页
              </GlassButton>
            )}
          </div>
        </>
      ) : (
        !error && <Loading />
      )}
    </>
  )
}
function Single({ edit = false }: { edit?: boolean }) {
  const { id } = useParams(),
    { write } = useAccess(),
    go = useNavigate()
  const target = `${api}/${id}`
  const { value: site, refresh, error, pending } = useResource<ManagedSite>(target, edit ? 0 : 60000)
  const [saving, setBusy] = useState(false),
    [log, setLog] = useState('live')
  if (!site) return error ? <Empty error title={error} retry={refresh} /> : <Loading />
  if (edit) return <Editor key={id} site={site} />
  async function enable(enabled: boolean) {
    setBusy(true)
    try {
      await write(target, 'PATCH', { enabled, config_revision: site?.config_revision })
      toast.success(enabled ? '已启用监测' : '已暂停监测')
      refresh()
    } catch (e) {
      toast.error(describe(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="stack">
      <EditTitle to={base} label="网站">
        <GlassButton asChild material="tinted" className={mainButton} icon={<Settings2 />}>
          <Link to={`${base}/${site.id}/edit`}>编辑</Link>
        </GlassButton>
      </EditTitle>
      <ErrorLine message={error} retry={refresh} />
      <ErrorLine message={assignmentWarning(site)?.detail} />
      <div className="columns site-detail">
        <div className="stack">
          <section className="sheet">
            <SiteFacts site={site} />
          </section>
          <Section
            title="监测策略"
            extra={
              <Switch
                label="启用监测"
                checked={site.enabled}
                disabled={saving || pending}
                onChange={(v) => void enable(v)}
              />
            }
          >
            <Rows
              rows={[
                ['检查位置', modeNames[site.agent_probe_mode]],
                [
                  '判定方式',
                  site.probe_priority
                    ? '探针优先'
                    : site.agent_probe_mode !== 'off' && site.agent_probe_status_enabled
                      ? '参考远端结果'
                      : '本地直检',
                ],
                [
                  '成功状态码',
                  site.method === 'TCP'
                    ? '连接成功'
                    : `${site.expected_status_min} – ${site.expected_status_max}`,
                ],
                ['请求超时', site.timeout_sec + ' 秒'],
                [
                  '公开范围',
                  site.hidden
                    ? '仅管理员'
                    : site.hide_url || site.method === 'TCP'
                      ? '不显示目标'
                      : '公开域名',
                ],
              ]}
            />
            <div className="form-actions">
              <Notice
                title={`移除 ${site.name}？`}
                detail="这项监测的所有检查记录将同时移除。暂停监测可以保留历史。"
                confirm="移除网站"
                action={async () => {
                  await write(target, 'DELETE', { config_revision: site.config_revision })
                  go(base, { replace: true })
                  toast.success('网站已移除')
                }}
              />
              <Apply
                disabled={!site.enabled || saving}
                action={async () => {
                  await write(target + '/check', 'POST')
                  refresh()
                }}
                pending="检查中"
                success="已检查"
              >
                立即直检
              </Apply>
            </div>
          </Section>
        </div>
        <Section
          title="检查记录"
          extra={
            <GlassTabs
              aria-label="记录版本"
              value={log}
              className="bg-slate-100 dark:bg-slate-800"
              onValueChange={setLog}
              options={[
                { value: 'live', label: '当前' },
                { value: 'past', label: '过往' },
              ]}
            />
          }
        >
          {log === 'live' ? <CheckLog checks={site.checks} /> : <Archive id={site.id} />}
        </Section>
      </div>
    </div>
  )
}
export default function Websites() {
  const id = useParams()['*']
  return (
    <Routes key={id}>
      <Route index element={<Listing />} />
      <Route path="new" element={<Editor />} />
      <Route path=":id/edit" element={<Single edit />} />
      <Route path=":id" element={<Single />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  )
}
