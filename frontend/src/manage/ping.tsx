import { useState } from 'react'
import { Link, Route, Routes, useParams, useNavigate } from 'react-router-dom'
import { ChevronRight, RadioTower, Settings2 } from 'lucide-react'
import { GlassButton, GlassTabs } from '@/components/liquid-glass'
import { Checkbox } from '@/components/liquid-glass/controls/Checkbox'
import { toast } from '@/components/liquid-glass/glass-toast'
import { useResource } from '@/app/api'
import { useStream } from '@/app/stream'
import { Back, Empty, ErrorLine, Hours, Loading, Section, Rows, mainButton } from '@/app/ui'
import { NotFound } from '@/app/shell'
import type { Series, Task } from '@/app/types'
import { PingGraph } from '@/monitor/node'
import { useAccess } from './auth'
import { Choice, PickNodes, Entry, Notice, must } from './fields'
import { Actions, CollectionHeader, EditTitle, Reorder } from './common'
const api = '/api/admin/ping',
  base = '/admin/ping'
const usePingTasks = (past: boolean) => useResource<{ tasks: Task[] }>(past ? `${api}?archived=1` : api)
function Listing({ past = false }: { past?: boolean }) {
  const { value, error, refresh } = usePingTasks(past)
  const [ordering, setOrder] = useState(false),
    go = useNavigate()
  if (!value) return error ? <Empty title={error} retry={refresh} error /> : <Loading />
  const items = value.tasks
  if (ordering)
    return (
      <Reorder
        items={items}
        kind="ping"
        done={(v) => {
          setOrder(false)
          if (v) refresh()
        }}
      />
    )
  return (
    <section className="sheet collection">
      <CollectionHeader
        title="连通性"
        kind="ping"
        count={items.length}
        reorder={!past ? () => setOrder(true) : undefined}
      />
      <GlassTabs
        aria-label="任务范围"
        className="bg-slate-100 dark:bg-slate-800"
        value={past ? 'past' : 'live'}
        onValueChange={(v) => go(base + (v === 'past' ? '/archive' : ''))}
        options={[
          { value: 'live', label: '运行中' },
          { value: 'past', label: '已归档' },
        ]}
      />
      <ErrorLine message={error} retry={refresh} />
      <div className="records">
        {items.length ? (
          items.map((t) => (
            <Link key={t.id} to={`${base}/${past ? 'archive/' : ''}${t.id}`} className="record">
              <span className="site-mark">
                <RadioTower />
              </span>
              <div>
                <strong>{t.name}</strong>
                <small>
                  {t.type.toUpperCase()} · {t.target}
                </small>
              </div>
              <span>{past ? '已归档' : t.all_clients ? '全部节点' : t.clients.length + ' 台节点'}</span>
              <ChevronRight />
            </Link>
          ))
        ) : (
          <Empty title={past ? '暂无归档任务' : '尚未创建连通性任务'} />
        )}
      </div>
    </section>
  )
}
function Editor({ task: t }: { task?: Task }) {
  const nodes = useStream((v) => v.roster),
    { write } = useAccess(),
    go = useNavigate()
  const [name, rename] = useState(t?.name || ''),
    [type, choose] = useState(t?.type || 'icmp'),
    [target, change] = useState(t?.target || ''),
    [all, assign] = useState(t?.all_clients ?? true),
    [ids, pick] = useState<string[]>(t?.clients || [])
  const previous = t ? `${base}/${t.id}` : base
  async function save() {
    must(name.trim() && target.trim(), '请填写名称和目标')
    must(all || ids.length, '请至少选择一个节点')
    const result = await write<{ task: Task; previous_id?: number }>(
      t ? `${api}/${t.id}` : api,
      t ? 'PATCH' : 'POST',
      { name, target, type, all_clients: all, clients: all ? [] : ids },
    )
    toast.success(result.previous_id ? '已保存，原线路已归档' : '连通性任务已保存')
    go(`${base}/${result.task.id}`, { replace: true })
  }
  return (
    <div className="stack edit-width">
      <div>
        <Back to={previous} label="连通性" />
      </div>
      <section className="sheet stack">
        <h1>{t ? '编辑' : '添加'}连通性任务</h1>
        <div className="form-grid">
          <Entry label="任务名称" value={name} onText={rename} maxLength={128} required />
          <Choice
            label="检测方式"
            value={type}
            onPick={(v) => choose(v as Task['type'])}
            options={[
              ['icmp', 'ICMP'],
              ['tcp', 'TCP'],
              ['http', 'HTTP'],
            ]}
          />
          <div className="span">
            <Entry
              label="检查目标"
              value={target}
              onText={change}
              maxLength={512}
              autoComplete="off"
              spellCheck={false}
              placeholder={
                type === 'tcp' ? 'example.org:443' : type === 'http' ? 'https://example.org' : 'example.org'
              }
              required
            />
          </div>
          <Checkbox label="全部节点" checked={all} onChange={assign} />
        </div>
        {!all && <PickNodes list={nodes} ids={ids} change={pick} />}
        {t && (t.target !== target || t.type !== type) && (
          <p className="muted">更换目标或方式后，原线路记录将独立归档。</p>
        )}
        <Actions cancel={() => go(previous)} save={save} />
      </section>
    </div>
  )
}
function Outcome({ task }: { task: Task }) {
  const [hours, set] = useState(6),
    [node, change] = useState('')
  const { value, error, refresh } = useResource<{ series: (Series & { uuid: string; name: string })[] }>(
    `${api}/${task.id}/history?hours=${hours}`,
    60000,
  )
  const selected = value?.series.find((n) => n.uuid === node) || value?.series[0]
  return (
    <Section title="延迟与丢包" extra={<Hours value={hours} change={set} />}>
      {' '}
      <ErrorLine message={error} retry={refresh} />
      {!value ? (
        !error && <Loading />
      ) : selected ? (
        <>
          <Choice
            label="查看节点"
            value={selected.uuid}
            onPick={change}
            options={value.series.map((n) => [n.uuid, n.name])}
            search={value.series.length > 8 ? '查找节点' : undefined}
          />
          <PingGraph data={selected} hours={hours} />
        </>
      ) : (
        <Empty title="没有连通性样本" />
      )}
    </Section>
  )
}
function Single({ past = false, edit = false }: { past?: boolean; edit?: boolean }) {
  const { id } = useParams(),
    { write } = useAccess(),
    go = useNavigate(),
    list = useStream((s) => s.roster)
  const { value, error, refresh } = usePingTasks(past)
  if (!value) return error ? <Empty title={error} error retry={refresh} /> : <Loading />
  const t = value.tasks.find((t) => String(t.id) === id)
  if (!t) return <NotFound />
  if (edit) return <Editor task={t} />
  const previous = base + (past ? '/archive' : '')
  return (
    <div className="stack">
      <EditTitle to={previous} label="连通性">
        {!past && (
          <GlassButton icon={<Settings2 />} asChild material="tinted" className={mainButton}>
            <Link to={`${base}/${t.id}/edit`}>编辑</Link>
          </GlassButton>
        )}
      </EditTitle>
      <div className="columns">
        <Outcome task={t} />
        <section className="sheet stack">
          <h1>{t.name}</h1>
          <Rows
            rows={[
              ['目标', t.target],
              ['方式', t.type.toUpperCase()],
              ['采样间隔', t.interval_sec + ' 秒'],
              [
                '执行节点',
                past
                  ? '已归档'
                  : t.all_clients
                    ? '全部节点'
                    : list
                        .filter((n) => t.clients.includes(n.uuid))
                        .map((n) => n.name)
                        .join('、'),
              ],
            ]}
          />
          <div>
            <Notice
              title={`移除 ${t.name}？`}
              detail="这条线路的历史样本也会移除。"
              confirm="移除任务"
              action={async () => {
                await write(api + '/' + t.id, 'DELETE')
                toast.success('已移除任务')
                go(previous, { replace: true })
              }}
            />
          </div>
        </section>
      </div>
    </div>
  )
}
export default function Ping() {
  const id = useParams()['*']
  return (
    <Routes key={id}>
      <Route index element={<Listing />} />
      <Route path="archive" element={<Listing past />} />
      <Route path="archive/:id" element={<Single past />} />
      <Route path="new" element={<Editor />} />
      <Route path=":id" element={<Single />} />
      <Route path=":id/edit" element={<Single edit />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  )
}
