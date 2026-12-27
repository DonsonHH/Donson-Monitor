import { Choice, FormInput } from '@/signal/Forms';
import { Box, Flex, Text } from '@radix-ui/themes';
import {
  BANDWIDTH_UNITS,
  TRAFFIC_LIMIT_TYPES,
  TRAFFIC_LIMIT_UNITS,
  TrafficLimitFormValue,
  TrafficLimitMode,
} from '../../utils/traffic';

export function TrafficLimitEditor({
  value,
  onChange,
}: {
  value: TrafficLimitFormValue;
  onChange: (value: TrafficLimitFormValue) => void;
}) {
  const update = (patch: Partial<TrafficLimitFormValue>) => onChange({ ...value, ...patch });

  return (
    <Box className="traffic-limit-editor">
      <Text size="2" weight="bold" style={{ display: 'block', marginBottom: 4 }}>
        流量限制
      </Text>
      <Flex className="traffic-limit-controls" gap="2" align="center" wrap="nowrap">
        <Choice
          label="限制模式"
          value={value.mode}
          onValueChange={(next) => update({ mode: next as TrafficLimitMode })}
          options={[
            { value: 'quota', label: '固定流量' },
            { value: 'unlimited', label: '无限流量' },
            { value: 'bandwidth', label: '带宽无限' },
          ]}
          className="traffic-limit-mode-select"
        />

        {value.mode === 'quota' && (
          <>
            <FormInput
              label="流量额度"
              className="traffic-limit-number-input"
              value={value.value}
              type="number"
              min="0"
              step="0.01"
              size="lg"
              onValueChange={(next) => update({ value: next })}
            />
            <Choice
              label="流量单位"
              value={value.unit}
              onValueChange={(next) => update({ unit: next as TrafficLimitFormValue['unit'] })}
              options={TRAFFIC_LIMIT_UNITS.map((o) => ({ value: o.value, label: o.label }))}
              className="traffic-limit-unit-select"
            />
            <Choice
              label="流量统计方式"
              value={value.type}
              onValueChange={(next) => update({ type: next })}
              options={TRAFFIC_LIMIT_TYPES.map((o) => ({ value: o.value, label: o.label }))}
              className="traffic-limit-type-select"
            />
          </>
        )}

        {value.mode === 'bandwidth' && (
          <>
            <FormInput
              label="带宽"
              className="traffic-limit-number-input"
              value={value.bandwidthValue}
              type="number"
              min="0"
              step="0.01"
              size="lg"
              onValueChange={(next) => update({ bandwidthValue: next })}
            />
            <Choice
              label="带宽单位"
              value={value.bandwidthUnit}
              onValueChange={(next) => update({ bandwidthUnit: next as TrafficLimitFormValue['bandwidthUnit'] })}
              options={BANDWIDTH_UNITS.map((value) => ({ value, label: value }))}
              className="traffic-limit-bandwidth-unit-select"
            />
          </>
        )}
      </Flex>
    </Box>
  );
}
