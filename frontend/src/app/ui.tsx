import { type ReactNode, type ComponentProps, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { ChevronRight, RefreshCw, Inbox, WifiOff, ArrowLeft, Check, Copy } from 'lucide-react'
import { GlassButton, GlassTabs, type GlassButtonSize, GlassActionButton } from '@/components/liquid-glass'
import { toast } from '@/components/liquid-glass/glass-toast'
import { date, valid, type Tone } from './format'
import { describe } from './api'
import { useStream } from './stream'

export const mainButton = 'bg-blue-600 text-white dark:bg-blue-500 dark:text-white'
// Use one selected text color so a moving glass lens stays readable across theme changes.
export const tabStyle = {
  className: 'control-tabs bg-slate-100 dark:bg-slate-800',
  highlightClassName: 'bg-[#18569c] dark:bg-[#385679]',
}
export const skyButton = 'bg-sky-100 text-sky-950 dark:bg-[#20354f] dark:text-[#edf4ff]'
export const soft = 'bg-slate-100 text-slate-800 dark:bg-slate-700 dark:text-slate-50'
export const fieldTint = 'bg-slate-100 text-slate-950 dark:bg-slate-700 dark:text-slate-50'
export const iconSize = { md: 'w-10 !px-0', lg: 'w-12 !px-0', sm: 'w-8 !px-0', xl: 'w-16 !px-0' } as const
export function Icon({
  name,
  icon,
  size = 'md',
  over = false,
  ...props
}: { name: string; icon: ReactNode; size?: GlassButtonSize; over?: boolean } & Omit<
  ComponentProps<typeof GlassButton>,
  'icon' | 'size' | 'children'
>) {
  return (
    <GlassButton
      {...props}
      aria-label={name}
      title={name}
      icon={icon}
      size={size}
      material={over ? 'clear' : 'tinted'}
      className={`${iconSize[size]} ${over ? '' : soft}`}
    />
  )
}
export function Back({ to, label = '返回' }: { to: string; label?: string }) {
  return (
    <GlassButton asChild icon={<ArrowLeft />} iconPosition="start" material="tinted" className={soft}>
      <Link to={to}>{label}</Link>
    </GlassButton>
  )
}
export function CopyText({ value, name = '复制' }: { value: string; name?: string }) {
  const [done, set] = useState(false)
  const timer = useRef<number>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  return (
    <Icon
      name={done ? '已复制' : name}
      icon={done ? <Check /> : <Copy />}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value)
          set(true)
          clearTimeout(timer.current)
          timer.current = window.setTimeout(() => set(false), 1600)
        } catch {
          toast.error('浏览器未允许复制，请手动选择内容')
        }
      }}
    />
  )
}
export function Apply({
  children = '保存',
  action,
  disabled = false,
  pending = '保存中',
  success = '已保存',
  resetKey,
  onFailure,
}: {
  children?: string
  action: () => Promise<unknown>
  disabled?: boolean
  pending?: string
  success?: string
  resetKey?: unknown
  onFailure?: (message: string) => void
}) {
  return (
    <GlassActionButton
      material="tinted"
      className={mainButton}
      onAction={action}
      disabled={disabled}
      pendingLabel={pending}
      successLabel={success}
      resetAfter={1300}
      resetKey={resetKey}
      onActionError={(e) => {
        if (e instanceof Error && e.name === 'AbortError') return
        if (onFailure) onFailure(describe(e))
        else toast.error(describe(e))
      }}
    >
      {children}
    </GlassActionButton>
  )
}
export function State({ label, tone }: { label: string; tone: Tone }) {
  return (
    <span className="status" data-tone={tone}>
      <i />
      {label}
    </span>
  )
}
export function Empty({
  title = '暂无记录',
  hint,
  retry,
  error = false,
}: {
  title?: string
  hint?: string
  retry?: () => void
  error?: boolean
}) {
  return (
    <div className="empty" role={error ? 'alert' : 'status'}>
      {error ? <WifiOff /> : <Inbox />}
      <strong>{title}</strong>
      {hint && <span>{hint}</span>}
      {retry && (
        <GlassButton material="tinted" className={soft} onClick={retry} icon={<RefreshCw />}>
          重新加载
        </GlassButton>
      )}
    </div>
  )
}
export function Loading({ children = '正在读取…' }: { children?: ReactNode }) {
  return (
    <div className="loading" role="status">
      <i />
      {children}
    </div>
  )
}
export function ErrorLine({ message, retry }: { message?: string; retry?: () => void }) {
  return message ? (
    <div className="error-line" role="alert">
      <span>{message}</span>
      {retry && <Icon name="重试" icon={<RefreshCw />} onClick={retry} />}
    </div>
  ) : null
}
export function Section({
  title,
  link,
  extra,
  children,
  className = '',
}: {
  title: string
  link?: string
  extra?: ReactNode
  children: ReactNode
  className?: string
}) {
  return (
    <section className={'sheet ' + className}>
      <div className="section-title">
        <h2>{title}</h2>
        {link ? (
          <GlassButton asChild size="sm" icon={<ChevronRight />} material="tinted" className={soft}>
            <Link to={link}>全部</Link>
          </GlassButton>
        ) : (
          extra
        )}
      </div>
      {children}
    </section>
  )
}
export function Meter({ value }: { value: number | null }) {
  return (
    <span className="meter" data-hot={(valid(value) && value >= 90) || undefined}>
      <i style={{ width: `${valid(value) ? Math.min(100, Math.max(0, value)) : 0}%` }} />
    </span>
  )
}
export function Stat({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="stat">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  )
}
export function Rows({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="fields">
      {rows.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value == null || value === '' ? '—' : value}</dd>
        </div>
      ))}
    </dl>
  )
}
export function Hours({
  value,
  change,
  options = [1, 6, 24],
}: {
  value: number
  change: (v: number) => void
  options?: number[]
}) {
  return (
    <GlassTabs
      aria-label="历史范围"
      {...tabStyle}
      value={String(value)}
      onValueChange={(v) => change(Number(v))}
      options={options.map((n) => ({ value: String(n), label: n >= 24 ? `${n / 24} 天` : `${n} 小时` }))}
    />
  )
}
export function Connection({ compact = false }: { compact?: boolean }) {
  const { state, time, frozen } = useStream()
  const label = {
    connecting: '同步中',
    live: '实时更新',
    offline: '已断线',
    polling: '定时更新',
    frozen: '只读快照',
  }[state]
  return (
    <span className="connection" data-link={state}>
      <span>
        <i />
        {label}
        {!compact && time && <time>{date(frozen || time, 'time')}</time>}
      </span>
    </span>
  )
}
