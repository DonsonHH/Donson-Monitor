import { useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { ArrowDown, ArrowUp, ListOrdered, Plus } from 'lucide-react'
import {
  GlassButton,
  GlassButtonGroup,
  GlassButtonGroupItem,
  GlassButtonGroupSeparator,
} from '@/components/liquid-glass'
import { toast } from '@/components/liquid-glass/glass-toast'
import { Apply, Back, Icon, mainButton, soft } from '@/app/ui'
import { Choice, Cancel, must } from './fields'
import { useAccess } from './auth'

type Kind = 'nodes' | 'sites' | 'ping'
const routes = {
  nodes: '/api/admin/nodes/order',
  sites: '/api/admin/websites/reorder',
  ping: '/api/admin/ping/order',
}
export function CollectionHeader({
  title,
  kind,
  count,
  extra,
  reorder,
}: {
  title: string
  kind: Kind
  count: number
  extra?: ReactNode
  reorder?: () => void
}) {
  return (
    <div className="section-title">
      <h1>
        {title} <em>{count}</em>
      </h1>
      <div className="inline-actions">
        {extra}
        {reorder && count > 1 && <Icon name="调整顺序" icon={<ListOrdered />} onClick={reorder} />}
        <GlassButton asChild icon={<Plus />} iconPosition="start" material="tinted" className={mainButton}>
          <Link to={`/admin/${kind}/new`}>添加</Link>
        </GlassButton>
      </div>
    </div>
  )
}
export function Reorder({
  items,
  kind,
  done,
}: {
  items: { id: string | number; name: string }[]
  kind: Kind
  done: (changed: boolean) => void
}) {
  const { write } = useAccess()
  const [order, set] = useState(() => items.map((i) => i.id)),
    [id, pick] = useState(String(order[0]))
  const pos = order.findIndex((v) => String(v) === id)
  const names = new Map(items.map((i) => [i.id, i.name]))
  const move = (step: number) => {
    const next = order.slice()
    next.splice(pos + step, 0, ...next.splice(pos, 1))
    set(next)
  }
  async function save() {
    must(order.length === items.length && order.every((i) => names.has(i)), '列表已发生变化，请重新调整')
    await write(
      routes[kind],
      kind === 'sites' ? 'POST' : 'PUT',
      kind === 'nodes' ? { uuids: order } : { ids: order },
    )
    toast.success('已更新顺序')
    done(true)
  }
  return (
    <section className="sheet stack">
      <h1>调整顺序</h1>
      <div className="order-tools">
        <Choice
          label="移动项目"
          value={id}
          options={order.map((v, i) => [String(v), `${i + 1}. ${names.get(v) ?? '已移除'}`])}
          onPick={pick}
        />
        <GlassButtonGroup aria-label="移动顺序" material="tinted" className={soft} size="lg">
          <GlassButtonGroupItem aria-label="上移" disabled={pos <= 0} onClick={() => move(-1)}>
            <ArrowUp />
          </GlassButtonGroupItem>
          <GlassButtonGroupSeparator />
          <GlassButtonGroupItem
            aria-label="下移"
            disabled={pos < 0 || pos >= order.length - 1}
            onClick={() => move(1)}
          >
            <ArrowDown />
          </GlassButtonGroupItem>
        </GlassButtonGroup>
      </div>
      <ol className="order-list">
        {order.map((v, i) => (
          <li key={v} aria-current={i === pos ? 'true' : undefined}>
            <span>{i + 1}</span>
            {names.get(v)}
          </li>
        ))}
      </ol>
      <Actions cancel={() => done(false)} save={save} />
    </section>
  )
}
export function Actions({
  save,
  cancel,
  label = '保存',
  disabled,
}: {
  save: () => Promise<unknown>
  cancel: () => void
  label?: string
  disabled?: boolean
}) {
  return (
    <div className="form-actions">
      <Cancel onClick={cancel} />
      <Apply action={save} disabled={disabled}>
        {label}
      </Apply>
    </div>
  )
}
export function EditTitle({ label, to, children }: { label: string; to: string; children?: ReactNode }) {
  return (
    <div className="section-title">
      <Back to={to} label={label} />
      <div className="inline-actions">{children}</div>
    </div>
  )
}
export function Secret({ title, value, after }: { title: string; value: string; after?: ReactNode }) {
  return (
    <div className="secret-view">
      <strong>{title}</strong>
      <code>{value}</code>
      {after}
    </div>
  )
}
