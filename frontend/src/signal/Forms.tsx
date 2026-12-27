import type { ComponentProps, ReactNode } from 'react'
import { Field, FieldLabel } from '@ui-sdk/react/field'
import { GlassButton } from '@/components/liquid-glass'
import { GlassInput } from '@/components/liquid-glass/glass-input'
import { GlassSelect, type GlassSelectOption } from '@/components/liquid-glass/glass-select'
import {
  GlassMenu,
  GlassMenuTrigger,
  GlassMenuContent,
  GlassMenuRadioGroup,
  GlassMenuRadioItem,
} from '@/components/liquid-glass/glass-menu'
import { ChevronDown } from 'lucide-react'

export const secondary = 'bg-slate-100 text-slate-800 dark:bg-slate-800 dark:text-slate-100'
export const primary = 'bg-blue-600 text-white'
export const danger = 'bg-rose-50 text-rose-700 dark:bg-rose-950 dark:text-rose-200'

export function Action({
  tone = 'normal',
  className = '',
  ...props
}: Omit<ComponentProps<typeof GlassButton>, 'material'> & { tone?: 'primary' | 'normal' | 'danger' }) {
  return (
    <GlassButton
      material="tinted"
      className={`${tone === 'primary' ? primary : tone === 'danger' ? danger : secondary} ${className}`}
      iconPosition="start"
      {...props}
    />
  )
}

type InputProps = Omit<
  ComponentProps<typeof GlassInput>,
  'value' | 'onValueChange' | 'onChange' | 'className' | 'material'
> & {
  label: ReactNode
  value: string | number | undefined
  onValueChange: (next: string) => void
  className?: string
  showLabel?: boolean
}
export function FormInput({
  label,
  value,
  onValueChange,
  className = '',
  showLabel = false,
  type,
  clearable,
  size = 'md',
  ...props
}: InputProps) {
  return (
    <Field className={`mn-field ${className}`}>
      <FieldLabel className={showLabel ? 'mn-label' : 'sr-only'}>{label}</FieldLabel>
      <GlassInput
        {...props}
        type={type}
        size={size}
        value={value == null ? '' : String(value)}
        onValueChange={onValueChange}
        material="tinted"
        className="w-full bg-slate-100 text-slate-900 dark:bg-slate-800 dark:text-slate-100"
        clearLabel="清空输入"
        clearable={clearable ?? !!props.start}
      />
    </Field>
  )
}
export function Choice({
  label,
  options,
  value,
  onValueChange,
  className = '',
  disabled = false,
  showLabel = false,
}: {
  label: ReactNode
  options: GlassSelectOption[]
  value: string
  onValueChange: (value: string) => void
  className?: string
  disabled?: boolean
  showLabel?: boolean
}) {
  return (
    <div className={`mn-choice ${className}`}>
      <GlassSelect
        label={showLabel ? label : <span className="sr-only">{label}</span>}
        options={options}
        value={value}
        disabled={disabled}
        onValueChange={(v) => {
          if (v !== null) onValueChange(v)
        }}
        className="!w-full min-w-0 !gap-0"
        empty="没有匹配项"
        search={options.length > 12 ? '搜索选项' : undefined}
      />
    </div>
  )
}

// List filters are menu commands. A tinted trigger can move with a long list without sampling the whole page.
export function FilterMenu({
  label,
  value,
  options,
  onValueChange,
}: {
  label: string
  value: string
  options: { label: string; value: string }[]
  onValueChange: (value: string) => void
}) {
  const selected = options.find((o) => o.value === value)
  return (
    <GlassMenu>
      <GlassMenuTrigger asChild>
        <GlassButton
          aria-label={label}
          size="lg"
          icon={<ChevronDown />}
          material="tinted"
          className={`mn-filter-menu !px-4 ${secondary}`}
        >
          <span className="block truncate">{selected?.label ?? label}</span>
        </GlassButton>
      </GlassMenuTrigger>
      <GlassMenuContent align="start">
        <GlassMenuRadioGroup value={value} onValueChange={onValueChange}>
          {options.map((o) => (
            <GlassMenuRadioItem key={o.value} value={o.value} closeOnSelect>
              {o.label}
            </GlassMenuRadioItem>
          ))}
        </GlassMenuRadioGroup>
      </GlassMenuContent>
    </GlassMenu>
  )
}
