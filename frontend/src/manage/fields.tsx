import { type ComponentProps, type ReactNode, useCallback, useState, useRef } from 'react'
import { Field, FieldLabel } from '@ui-sdk/react/field'
import { GlassInput, GlassInputError } from '@/components/liquid-glass/glass-input'
import { GlassSelect } from '@/components/liquid-glass/glass-select'
import { GlassButton, GlassSlideToConfirm } from '@/components/liquid-glass'
import { Checkbox } from '@/components/liquid-glass/controls/Checkbox'
import {
  GlassDialog,
  GlassDialogClose,
  GlassDialogContent,
  GlassDialogFooter,
  GlassDialogTitle,
  GlassDialogDescription,
} from '@/components/liquid-glass/glass-dialog'
import { Eye, EyeOff } from 'lucide-react'
import { toast } from '@/components/liquid-glass/glass-toast'
import { Icon, fieldTint, soft } from '@/app/ui'
import { ApiError, describe } from '@/app/api'
import type { Machine } from '@/app/types'

type EntryProps = { label: string; onText: (v: string) => void; value: string; hint?: string } & Omit<
  ComponentProps<typeof GlassInput>,
  'onValueChange' | 'value' | 'size'
>
export function Entry({ label, onText, hint, value, type = 'text', ...props }: EntryProps) {
  const [show, toggle] = useState(false)
  const secret = type === 'password'
  return (
    <Field className="entry" name={props.name}>
      <FieldLabel className="entry-label">{label}</FieldLabel>
      <div className="entry-control">
        <GlassInput
          {...props}
          className={'w-full ' + fieldTint}
          material="tinted"
          type={secret && show ? 'text' : type}
          value={value}
          onValueChange={onText}
          clearable={!secret && type !== 'number'}
          clearLabel={`清除${label}`}
        />
        {secret && (
          <Icon
            name={(show ? '隐藏' : '显示') + label}
            icon={show ? <EyeOff /> : <Eye />}
            onClick={() => toggle(!show)}
          />
        )}
      </div>
      {props.required && <GlassInputError match="valueMissing">请填写{label}</GlassInputError>}
      {hint && <small>{hint}</small>}
    </Field>
  )
}
export function Choice({
  label,
  value,
  onPick,
  options,
  disabled = false,
  search,
}: {
  label: string
  value: string
  onPick: (v: string) => void
  options: (string | [string, string])[]
  disabled?: boolean
  search?: string
}) {
  return (
    <GlassSelect
      label={label}
      value={value}
      className="w-full"
      disabled={disabled}
      search={search}
      empty="没有匹配选项"
      onValueChange={(v) => {
        if (v !== null) onPick(v)
      }}
      options={options.map((o) =>
        typeof o === 'string' ? { label: o, value: o } : { label: o[1], value: o[0] },
      )}
    />
  )
}
export function PickNodes({
  list,
  ids,
  change,
}: {
  list: Machine[]
  ids: string[]
  change: (v: string[]) => void
}) {
  const missing = ids.filter((id) => !list.some((n) => n.uuid === id))
  return (
    <fieldset className="node-choice">
      <legend>执行节点</legend>
      {!list.length && <small>请先添加节点</small>}
      {list.map((n) => (
        <Checkbox
          key={n.uuid}
          label={n.name + (n.hidden ? ' · 隐藏' : '')}
          checked={ids.includes(n.uuid)}
          onChange={(v) => change(v ? [...ids, n.uuid] : ids.filter((id) => id !== n.uuid))}
        />
      ))}
      {!!missing.length && <small>有 {missing.length} 个节点已不在当前列表中</small>}
    </fieldset>
  )
}
export function NumberEntry({
  label,
  value,
  change,
  min,
  max,
  step = 1,
  hint,
}: {
  label: string
  value: number
  change: (value: number) => void
  min: number
  max: number
  step?: number
  hint?: string
}) {
  return (
    <Entry
      type="number"
      label={label}
      inputMode={step === 1 ? 'numeric' : 'decimal'}
      min={min}
      max={max}
      step={step}
      value={Number.isFinite(value) ? String(value) : ''}
      onText={(v) => change(v === '' ? NaN : Number(v))}
      hint={hint}
      required
    />
  )
}
export function Notice({
  title,
  detail,
  confirm,
  action,
  children,
}: {
  title: string
  detail: string
  confirm: string
  action: () => Promise<unknown>
  children?: ReactNode
}) {
  const [open, set] = useState(false)
  const busy = useRef(false)
  const submit = useCallback(async () => {
    if (busy.current) return
    busy.current = true
    try {
      await action()
      set(false)
    } catch (e) {
      if (!(e instanceof Error && e.name === 'AbortError')) toast.error(describe(e))
      throw e
    } finally {
      busy.current = false
    }
  }, [action])
  return (
    <>
      <GlassButton
        material="tinted"
        className="bg-red-50 text-red-700 dark:bg-red-950 dark:text-red-200"
        onClick={() => set(true)}
      >
        {children || confirm}
      </GlassButton>
      {open && (
        <GlassDialog
          alert
          open
          onOpenChange={(v) => {
            if (!busy.current) set(v)
          }}
        >
          <GlassDialogContent>
            <GlassDialogTitle>{title}</GlassDialogTitle>
            <GlassDialogDescription>{detail}</GlassDialogDescription>
            <GlassSlideToConfirm
              onConfirm={submit}
              pendingLabel="正在处理"
              successLabel="已完成"
              errorLabel="未完成，滑动重试"
            >{`滑动${confirm}`}</GlassSlideToConfirm>
            <GlassDialogFooter>
              <GlassDialogClose>取消</GlassDialogClose>
            </GlassDialogFooter>
          </GlassDialogContent>
        </GlassDialog>
      )}
    </>
  )
}
export function must(valid: unknown, message: string): asserts valid {
  if (!valid) throw new ApiError(400, 'validation', message)
}
export function useSubmit() {
  const wrap = useRef<HTMLDivElement>(null)
  const submit = () => {
    wrap.current?.querySelector<HTMLButtonElement>('button')?.click()
  }
  return { wrap, submit }
}
export function Cancel({ onClick }: { onClick: () => void }) {
  return (
    <GlassButton onClick={onClick} material="tinted" className={soft}>
      取消
    </GlassButton>
  )
}
