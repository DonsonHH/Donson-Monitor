import { Choice } from '@/signal/Forms';
import { GlassButton } from '@/components/liquid-glass';
import { GlassDateReel } from '@/components/liquid-glass/glass-date-reel';
import {
  GlassPopover,
  GlassPopoverTrigger,
  GlassPopoverContent,
  GlassPopoverTitle,
  GlassPopoverClose,
} from '@/components/liquid-glass/glass-popover';
import { Text } from '@radix-ui/themes';

import {
  BILLING_CYCLE_OPTIONS,
  COMMON_CURRENCIES,
  formatBillingCycle,
  getLongTermDateValue,
} from '../../utils/billing';

export function CurrencySymbols({ onPick, value }: { onPick: (value: string) => void; value: string }) {
  const items: { value: string; label: string }[] = COMMON_CURRENCIES.map((c) => ({
    value: c.symbol,
    label: `${c.symbol}  ${c.name}`,
  }));
  if (value && !items.some((c) => c.value === value)) items.unshift({ value, label: value });
  return <Choice label="常用货币" showLabel value={value} options={items} onValueChange={onPick} />;
}

export function BillingCycleSelect({
  value,
  onChange,
  label = '计费周期',
}: {
  value: number | string | null | undefined;
  onChange: (value: number) => void;
  label?: string;
}) {
  const selectedValue = String(value || 30);
  const hasPreset = BILLING_CYCLE_OPTIONS.some((option) => String(option.value) === selectedValue);

  return (
    <div data-form-item="" className="billing-cycle-field">
      <Text size="2" weight="bold" style={{ display: 'block', marginBottom: 4 }}>
        {label}
      </Text>
      <Choice
        label={label}
        value={selectedValue}
        onValueChange={(next) => onChange(parseInt(next, 10))}
        options={[
          ...(!hasPreset
            ? [{ value: selectedValue, label: formatBillingCycle(Number(selectedValue)) || selectedValue + '天' }]
            : []),
          ...BILLING_CYCLE_OPTIONS.map((o) => ({ value: String(o.value), label: o.label })),
        ]}
        className="billing-cycle-select"
      />
    </div>
  );
}

export function ExpiryDateInput({
  value,
  onChange,
  label = '到期时间',
}: {
  value: string;
  onChange: (value: string) => void;
  label?: string;
}) {
  return (
    <div className="expiry-date-field">
      <Text size="2" weight="bold" style={{ display: 'block', marginBottom: 6 }}>
        {label}
      </Text>
      <div className="sig-expiry-controls">
        <GlassPopover>
          <GlassPopoverTrigger aria-label={label}>{value || '选择日期'}</GlassPopoverTrigger>
          <GlassPopoverContent over="edge" align="start">
            <GlassPopoverTitle>{label}</GlassPopoverTitle>
            <GlassDateReel
              aria-label={label}
              mode="date"
              locale="zh-CN"
              value={value || null}
              onValueChange={(v) => onChange(v || '')}
            />
            <GlassPopoverClose variant="solid">完成</GlassPopoverClose>
          </GlassPopoverContent>
        </GlassPopover>
        <GlassButton type="button" size="lg" onClick={() => onChange(getLongTermDateValue())}>
          长期
        </GlassButton>
        {value && (
          <GlassButton type="button" size="lg" onClick={() => onChange('')}>
            清空
          </GlassButton>
        )}
      </div>
    </div>
  );
}
