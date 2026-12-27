/**
 * Reusable SettingCard components for admin forms.
 * Provides collapsible sections with consistent styling
 */
import React, { useId, useState } from 'react';
import { Switch } from '@/components/liquid-glass/controls/Switch';
import { GlassInput } from '@/components/liquid-glass/glass-input';
import { Field, FieldLabel } from '@ui-sdk/react/field';
import { Flex, Text } from '@radix-ui/themes';
import { Action } from '@/signal/Forms';
import { ChevronDown, ChevronRight } from 'lucide-react';

/* ========== Collapsible SettingCard ========== */
interface SettingCardProps {
  title: string;
  description?: string;
  children: React.ReactNode;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

export function SettingCard({
  title,
  description,
  children,
  defaultOpen = true,
  open: controlledOpen,
  onOpenChange,
}: SettingCardProps) {
  const id = useId();
  const [internalOpen, setInternalOpen] = useState(defaultOpen);
  const isControlled = controlledOpen !== undefined;
  const open = isControlled ? controlledOpen : internalOpen;

  const toggle = () => {
    const next = !open;
    if (isControlled) {
      onOpenChange?.(next);
    } else {
      setInternalOpen(next);
      onOpenChange?.(next);
    }
  };

  return (
    <section className="mn-section">
      <header className="mn-section-top">
        <div>
          <h2>{title}</h2>
          {description && <p>{description}</p>}
        </div>
        <Action
          className="w-10 !px-0"
          aria-label={`${open ? '收起' : '展开'}${title}`}
          aria-controls={id}
          aria-expanded={open}
          onClick={toggle}
          icon={open ? <ChevronDown /> : <ChevronRight />}
        />
      </header>
      <div id={id} hidden={!open}>
        {open && <div className="mn-section-body">{children}</div>}
      </div>
    </section>
  );
}

/* ========== Setting Row ========== */
interface SettingRowProps {
  label: string;
  description?: string;
  children: React.ReactNode;
}

export function SettingRow({ label, description, children }: SettingRowProps) {
  return (
    <Flex justify="between" align="center" style={{ padding: '8px 0' }}>
      <Flex direction="column" style={{ flex: 1, minWidth: 0 }}>
        <Text size="2" weight="medium">
          {label}
        </Text>
        {description && (
          <Text size="1" color="gray">
            {description}
          </Text>
        )}
      </Flex>
      <div style={{ flexShrink: 0, marginLeft: 16 }}>{children}</div>
    </Flex>
  );
}

/* ========== Setting Toggle ========== */
interface SettingToggleProps {
  label: string;
  description?: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}

export function SettingToggle({ label, description, checked, onCheckedChange }: SettingToggleProps) {
  return (
    <div className="sig-setting-flip">
      <Switch label={label} description={description} labelSide="left" checked={checked} onChange={onCheckedChange} />
    </div>
  );
}

/* ========== Setting Input ========== */
interface SettingInputProps {
  label: string;
  description?: string;
  value: string;
  onChange: (value: string) => void;
  type?: string;
  placeholder?: string;
  width?: number | string;
}

export function SettingInput({ label, description, value, onChange, type, placeholder, width }: SettingInputProps) {
  const inputWidth = width || (type === 'number' ? 180 : type === 'password' ? 360 : 420);

  return (
    <Field
      className="mn-field"
      style={{
        maxWidth: '100%',
        width: typeof inputWidth === 'string' && inputWidth.endsWith('ch') ? '100%' : inputWidth,
      }}
    >
      <FieldLabel className="text-sm font-medium">{label}</FieldLabel>
      {description && (
        <Text size="1" color="gray">
          {description}
        </Text>
      )}
      <GlassInput
        material="tinted"
        className="w-full bg-slate-100 text-slate-900 dark:bg-slate-800 dark:text-slate-100"
        clearLabel="清空"
        value={value}
        onValueChange={onChange}
        type={type === 'number' ? 'number' : type === 'password' ? 'password' : 'text'}
        clearable={false}
        placeholder={placeholder}
      />
    </Field>
  );
}

/* ========== Setting Textarea ========== */
interface SettingTextareaProps {
  label: string;
  description?: string;
  value: string;
  onChange: (value: string) => void;
  rows?: number;
  placeholder?: string;
}

export function SettingTextarea({ label, description, value, onChange, rows, placeholder }: SettingTextareaProps) {
  return (
    <div style={{ marginBottom: 12 }}>
      <Text size="2" weight="medium" style={{ display: 'block', marginBottom: 4 }}>
        {label}
      </Text>
      {description && (
        <Text size="1" color="gray" style={{ display: 'block', marginBottom: 6 }}>
          {description}
        </Text>
      )}
      <textarea
        aria-label={label}
        style={{ width: 'min(720px, 100%)' }}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        rows={rows || 3}
        placeholder={placeholder}
      />
    </div>
  );
}
