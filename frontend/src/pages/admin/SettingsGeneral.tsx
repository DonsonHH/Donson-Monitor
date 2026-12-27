import { GlassActionButton, GlassButton, GlassSlideToConfirm } from '@/components/liquid-glass';
import {
  GlassDialog,
  GlassDialogContent,
  GlassDialogTitle,
  GlassDialogDescription,
  GlassDialogClose,
  GlassDialogFooter,
} from '@/components/liquid-glass/glass-dialog';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useOutletContext } from 'react-router-dom';
import { Badge, Box, Flex, Text } from '@radix-ui/themes';
import { Database, Gauge, HardDrive, RefreshCw, Save } from 'lucide-react';
import { toast } from '@/components/liquid-glass/glass-toast';
import Loading from '../../components/Loading';
import { useApi } from '../../contexts/AuthContext';
import { LIVE_POLL_SETTINGS_UPDATED_EVENT } from '../../contexts/livePolling';
import { SettingCard, SettingInput, SettingToggle } from '../../components/admin/SettingCard';
import { getChangedSettings, type SettingsMap } from '../../utils/settingsDiff';
import { notifyPublicDataUpdated } from '../../utils/publicDataEvents';
import type { SettingsLayoutOutletContext } from './SettingsLayout';

interface CapacityEstimate {
  clients: number;
  gpu_clients?: number;
  capacity_daily_view_minutes?: number;
  record_persist_interval_sec?: number;
  ping_record_persist_interval_sec?: number;
  record_high_watermark_rows?: number;
  active_monitor_records_per_day?: number;
  idle_monitor_records_per_day?: number;
  monitor_records_per_day?: number;
  active_gpu_snapshots_per_day?: number;
  idle_gpu_snapshots_per_day?: number;
  gpu_snapshots_per_day?: number;
  estimated_rows_retained?: number;
  estimated_storage_bytes?: number;
  estimated_gpu_snapshots_retained?: number;
  ping_records_per_day: number;
  total_estimated_business_rows_per_day?: number;
  capacity_count_checks_per_day?: number;
  ping_result_reports_per_day?: number;
  agent_ping_task_pulls_per_day?: number;
  agent_basic_info_reports_per_day?: number;
  agent_websocket_connects_per_day?: number;
  agent_websocket_messages_per_day?: number;
  cron_invocations_per_day?: number;
  admin_tour_worker_requests?: number;
  estimated_worker_requests_per_day?: number;
  estimated_durable_object_requests_per_day?: number;
  legacy_ping_records_per_day?: number;
  ping_records_saved_per_day?: number;
  ping_storage_mode?: string;
  ping_tasks?: Array<{
    id: number;
    name?: string;
    target_client_count?: number;
  }>;
  actual_row_counts?: {
    records?: number;
    gpu_records?: number;
    gpu_snapshots?: number;
    ping_records?: number;
    ping_snapshots?: number;
    audit_logs?: number;
  } | null;
  row_counts_capped?: Record<string, boolean> | null;
  row_counts_limit?: number | null;
  expired_row_counts?: {
    records?: number;
    gpu_records?: number;
    gpu_snapshots?: number;
    ping_records?: number;
    ping_snapshots?: number;
    audit_logs?: number;
  } | null;
  row_counts_checked_at?: string;
  row_counts_cache_seconds?: number;
  quota_reference?: {
    database?: {
      estimated_row_bytes?: {
        monitor_record?: number;
        gpu_snapshot?: number;
        ping_record?: number;
        ping_snapshot?: number;
      };
    };
  };
}

const DEFAULT_RETENTION_HOURS = 72;
const MAX_RETENTION_HOURS = 72;
const DEFAULT_ACTIVE_SAMPLE_SEC = 3;
const DEFAULT_IDLE_UPLOAD_SEC = 120;
const MIN_IDLE_UPLOAD_SEC = 60;
const DEFAULT_VIEWER_TTL_SEC = 120;
const DEFAULT_RECORD_PERSIST_SEC = 120;
const DEFAULT_PING_RECORD_PERSIST_SEC = 120;
const DEFAULT_RECORD_HIGH_WATERMARK_ROWS = 450_000;
const DEFAULT_DAILY_VIEW_MINUTES = 60;
const ESTIMATED_MONITOR_RECORD_BYTES = 420;
const ESTIMATED_GPU_SNAPSHOT_BYTES = 420;
const ESTIMATED_PING_RECORD_BYTES = 160;
const ESTIMATED_PING_SNAPSHOT_BYTES = 220;
const CAPACITY_COUNT_FAR_CHECK_SEC = 6 * 60 * 60;
const CAPACITY_COUNT_NEAR_CHECK_SEC = 10 * 60;
const CAPACITY_COUNT_CRITICAL_CHECK_SEC = 60;

function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

function formatInteger(value: number | undefined): string {
  return Math.ceil(Number(value || 0)).toLocaleString();
}

function formatBytes(bytes: number | undefined): string {
  const value = Math.max(0, Number(bytes || 0));
  if (value >= 1024 * 1024 * 1024) return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`;
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${Math.round(value)} B`;
}

function formatPercent(value: number): string {
  if (!Number.isFinite(value)) return '0%';
  if (value < 0.1 && value > 0) return '<0.1%';
  return `${value.toFixed(value >= 10 ? 0 : 1)}%`;
}

function getSettingValue(settings: SettingsMap, key: string, fallback: string): string {
  return Object.prototype.hasOwnProperty.call(settings, key) ? settings[key] : fallback;
}

function getPercentTone(value: number): 'green' | 'amber' | 'red' {
  if (value >= 70) return 'red';
  if (value >= 45) return 'amber';
  return 'green';
}

function sumRowCounts(counts: CapacityEstimate['expired_row_counts']): number {
  if (!counts) return 0;
  return (
    Number(counts.records || 0) +
    Number(counts.gpu_records || 0) +
    Number(counts.gpu_snapshots || 0) +
    Number(counts.ping_records || 0) +
    Number(counts.ping_snapshots || 0) +
    Number(counts.audit_logs || 0)
  );
}

function dailySamplesPerClient(intervalSec: number): number {
  return intervalSec > 0 ? Math.ceil(86400 / intervalSec) : 0;
}

function estimateCapacityCountCheckIntervalSec(estimatedRows: number, highWatermarkRows: number): number {
  if (highWatermarkRows <= 0) return CAPACITY_COUNT_NEAR_CHECK_SEC;
  const ratio = estimatedRows / highWatermarkRows;
  if (ratio >= 0.95) return CAPACITY_COUNT_CRITICAL_CHECK_SEC;
  if (ratio >= 0.8) return CAPACITY_COUNT_NEAR_CHECK_SEC;
  return CAPACITY_COUNT_FAR_CHECK_SEC;
}

function inferPingCoveredClients(capacity: CapacityEstimate | null, clients: number, intervalSec: number): number {
  const pingTasks = capacity?.ping_tasks || [];
  if (clients <= 0 || pingTasks.length === 0) return 0;

  const aggregateReportsPerDay = Math.max(
    0,
    Number(capacity?.ping_result_reports_per_day || capacity?.ping_records_per_day || 0),
  );
  const rowsPerClient = dailySamplesPerClient(intervalSec);
  if (aggregateReportsPerDay > 0 && rowsPerClient > 0) {
    return Math.min(clients, Math.max(0, Math.round(aggregateReportsPerDay / rowsPerClient)));
  }

  const summedTaskTargets = pingTasks.reduce(
    (sum, task) => sum + Math.max(0, Number(task.target_client_count || 0)),
    0,
  );
  return Math.min(clients, summedTaskTargets);
}

function EstimateMetric({
  label,
  value,
  tone,
  density = 'medium',
}: {
  label: string;
  value: string;
  tone?: 'blue' | 'green' | 'amber' | 'orange' | 'red' | 'purple';
  density?: 'short' | 'medium' | 'long';
}) {
  return (
    <Flex
      direction="column"
      gap="1"
      className={`quota-estimate-metric quota-estimate-metric-${density}`}
      style={{ minWidth: 0 }}
    >
      <Text size="1" color="gray">
        {label}
      </Text>
      <Badge variant="soft" color={tone || 'gray'} style={{ width: 'fit-content' }}>
        {value}
      </Badge>
    </Flex>
  );
}

function QuotaBar({
  label,
  value,
  percent,
  caption,
  icon,
}: {
  label: string;
  value: string;
  percent: number;
  caption: string;
  icon: React.ReactNode;
}) {
  const clamped = Math.max(0, Math.min(100, percent));
  const tone = getPercentTone(percent);

  return (
    <div className={`quota-estimate-card quota-estimate-card-${tone}`}>
      <Flex align="center" justify="between" gap="3">
        <Flex align="center" gap="2" style={{ minWidth: 0 }}>
          <span className="quota-estimate-icon" aria-hidden="true">
            {icon}
          </span>
          <Flex direction="column" style={{ minWidth: 0 }}>
            <Text size="1" color="gray">
              {label}
            </Text>
            <Text size="3" weight="bold" style={{ fontFamily: 'var(--font-mono, monospace)' }}>
              {value}
            </Text>
          </Flex>
        </Flex>
        <Badge variant="soft" color={tone}>
          {formatPercent(percent)}
        </Badge>
      </Flex>
      <div className="quota-estimate-track" aria-hidden="true">
        <div className="quota-estimate-fill" style={{ width: `${clamped}%` }} />
      </div>
      <Text size="1" color="gray">
        {caption}
      </Text>
    </div>
  );
}

export default function SettingsGeneral() {
  const apiFetch = useApi();
  const { setAction, settingsCache, loadSettingsScope, setSettingsScope } =
    useOutletContext<SettingsLayoutOutletContext>();
  const [settings, setSettings] = useState<SettingsMap>(() => settingsCache.general || {});
  const [originalSettings, setOriginalSettings] = useState<SettingsMap>(() => settingsCache.general || {});
  const [capacity, setCapacity] = useState<CapacityEstimate | null>(null);
  const [loading, setLoading] = useState(!settingsCache.general);
  const [loadError, setLoadError] = useState(false);
  const [attempt, retry] = useState(0);
  const [saving, setSaving] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [refreshingCounts, setRefreshingCounts] = useState(false);
  const [showCleanup, setShowCleanup] = useState(false);

  const refreshCapacity = useCallback(
    async (forceCounts = false) => {
      const path = forceCounts ? '/admin/capacity?refresh_counts=true' : '/admin/capacity';
      try {
        const capacityData = await apiFetch(path);
        if (capacityData && typeof capacityData === 'object') {
          setCapacity(capacityData as CapacityEstimate);
          return true;
        }
      } catch {}
      return false;
    },
    [apiFetch],
  );

  useEffect(() => {
    let current = true;
    setLoadError(false);
    loadSettingsScope('general')
      .then((settingsData) => {
        if (!current) return;
        setSettings(settingsData);
        setOriginalSettings(settingsData);
      })
      .catch(() => {
        if (current) setLoadError(true);
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    setCapacity(null);
    apiFetch('/admin/capacity')
      .then((data) => {
        if (current && data && typeof data === 'object' && !Array.isArray(data)) setCapacity(data as CapacityEstimate);
      })
      .catch(() => {
        if (current) toast.error('暂时无法读取容量，稍后可刷新实际行数');
      });
    return () => {
      current = false;
    };
  }, [apiFetch, attempt, loadSettingsScope]);

  const updateSetting = (key: string, value: string) => {
    setSettings((prev) => ({ ...prev, [key]: value }));
  };

  const updateRetentionHours = (value: string) => {
    setSettings((prev) => ({
      ...prev,
      record_preserve_time: value,
      ping_record_preserve_time: value,
    }));
  };

  const derived = useMemo(() => {
    const hasLocalCapacityEdits = [
      'record_enabled',
      'record_preserve_time',
      'ping_record_preserve_time',
      'live_poll_active_interval_sec',
      'live_poll_idle_interval_sec',
      'record_persist_interval_sec',
      'ping_record_persist_interval_sec',
      'record_high_watermark_rows',
      'capacity_daily_view_minutes',
    ].some((key) => settings[key] !== originalSettings[key]);
    const clients = Math.max(0, Number(capacity?.clients || 0));
    const gpuClients = Math.max(0, Number(capacity?.gpu_clients || 0));
    const hasActualRowCounts = Boolean(capacity?.actual_row_counts);
    const hasExpiredRowCounts = Boolean(capacity?.expired_row_counts);
    const actualRows = sumRowCounts(capacity?.actual_row_counts);
    const cappedRowCounts = Object.values(capacity?.row_counts_capped || {}).some(Boolean);
    const expiredBacklogRows = hasExpiredRowCounts ? sumRowCounts(capacity?.expired_row_counts) : 0;
    const retentionHours = clampInteger(
      settings.record_preserve_time || settings.ping_record_preserve_time,
      DEFAULT_RETENTION_HOURS,
      1,
      MAX_RETENTION_HOURS,
    );
    const recordEnabled = settings.record_enabled !== 'false';
    const sampleIntervalSec = clampInteger(settings.live_poll_active_interval_sec, DEFAULT_ACTIVE_SAMPLE_SEC, 3, 300);
    const idleUploadIntervalSec = clampInteger(
      settings.live_poll_idle_interval_sec,
      DEFAULT_IDLE_UPLOAD_SEC,
      MIN_IDLE_UPLOAD_SEC,
      3600,
    );
    const viewerTtlSec = clampInteger(settings.live_poll_active_max_duration_sec, DEFAULT_VIEWER_TTL_SEC, 60, 3600);
    const recordPersistIntervalSec = clampInteger(
      settings.record_persist_interval_sec,
      Number(capacity?.record_persist_interval_sec || DEFAULT_RECORD_PERSIST_SEC),
      3,
      3600,
    );
    const pingRecordPersistIntervalSec = clampInteger(
      settings.ping_record_persist_interval_sec,
      Number(capacity?.ping_record_persist_interval_sec || DEFAULT_PING_RECORD_PERSIST_SEC),
      60,
      3600,
    );
    const capacityPingRecordPersistIntervalSec = clampInteger(
      capacity?.ping_record_persist_interval_sec,
      DEFAULT_PING_RECORD_PERSIST_SEC,
      60,
      3600,
    );
    const recordHighWatermarkRows = clampInteger(
      settings.record_high_watermark_rows,
      Number(capacity?.record_high_watermark_rows || DEFAULT_RECORD_HIGH_WATERMARK_ROWS),
      1000,
      10_000_000,
    );
    const dailyViewMinutes = clampInteger(
      settings.capacity_daily_view_minutes,
      Number(capacity?.capacity_daily_view_minutes || DEFAULT_DAILY_VIEW_MINUTES),
      0,
      1440,
    );

    const activeSecondsPerDay = dailyViewMinutes * 60;
    const idleSecondsPerDay = Math.max(0, 86400 - activeSecondsPerDay);
    const activePersistIntervalSec = Math.max(sampleIntervalSec, recordPersistIntervalSec);
    const idlePersistIntervalSec = Math.max(idleUploadIntervalSec, recordPersistIntervalSec);
    const localActiveMonitorWritesPerDay =
      recordEnabled && activeSecondsPerDay > 0
        ? Math.ceil((clients * activeSecondsPerDay) / activePersistIntervalSec)
        : 0;
    const localIdleMonitorWritesPerDay =
      recordEnabled && idleSecondsPerDay > 0 ? Math.ceil((clients * idleSecondsPerDay) / idlePersistIntervalSec) : 0;
    const localMonitorWritesPerDay = localActiveMonitorWritesPerDay + localIdleMonitorWritesPerDay;
    const localActiveGpuWritesPerDay =
      recordEnabled && activeSecondsPerDay > 0
        ? Math.ceil((gpuClients * activeSecondsPerDay) / activePersistIntervalSec)
        : 0;
    const localIdleGpuWritesPerDay =
      recordEnabled && idleSecondsPerDay > 0 ? Math.ceil((gpuClients * idleSecondsPerDay) / idlePersistIntervalSec) : 0;
    const localGpuSnapshotsPerDay = localActiveGpuWritesPerDay + localIdleGpuWritesPerDay;
    const activeMonitorWritesPerDay = hasLocalCapacityEdits
      ? localActiveMonitorWritesPerDay
      : Math.max(localActiveMonitorWritesPerDay, Number(capacity?.active_monitor_records_per_day || 0));
    const idleMonitorWritesPerDay = hasLocalCapacityEdits
      ? localIdleMonitorWritesPerDay
      : Math.max(localIdleMonitorWritesPerDay, Number(capacity?.idle_monitor_records_per_day || 0));
    const monitorWritesPerDay = hasLocalCapacityEdits
      ? localMonitorWritesPerDay
      : Math.max(localMonitorWritesPerDay, Number(capacity?.monitor_records_per_day || 0));
    const activeGpuWritesPerDay = hasLocalCapacityEdits
      ? localActiveGpuWritesPerDay
      : Math.max(localActiveGpuWritesPerDay, Number(capacity?.active_gpu_snapshots_per_day || 0));
    const idleGpuWritesPerDay = hasLocalCapacityEdits
      ? localIdleGpuWritesPerDay
      : Math.max(localIdleGpuWritesPerDay, Number(capacity?.idle_gpu_snapshots_per_day || 0));
    const gpuSnapshotsPerDay = hasLocalCapacityEdits
      ? localGpuSnapshotsPerDay
      : Math.max(localGpuSnapshotsPerDay, Number(capacity?.gpu_snapshots_per_day || 0));
    const pingCoveredClients = inferPingCoveredClients(capacity, clients, capacityPingRecordPersistIntervalSec);
    const pingRowsPerClientPerDay = dailySamplesPerClient(pingRecordPersistIntervalSec);
    const localPingRowsPerDay = recordEnabled ? pingCoveredClients * pingRowsPerClientPerDay : 0;
    const localPingResultReportsPerDay = pingCoveredClients * pingRowsPerClientPerDay;
    const pingRowsPerDay = hasLocalCapacityEdits
      ? localPingRowsPerDay
      : Math.max(localPingRowsPerDay, Number(capacity?.ping_records_per_day || 0));
    const pingResultReportsPerDay = hasLocalCapacityEdits
      ? localPingResultReportsPerDay
      : Math.max(localPingResultReportsPerDay, Number(capacity?.ping_result_reports_per_day || 0));
    const estimatedMonitorRowsRetained = Math.ceil((monitorWritesPerDay * retentionHours) / 24);
    const estimatedGpuRowsRetained = Math.ceil((gpuSnapshotsPerDay * retentionHours) / 24);
    const estimatedPingRowsRetained = Math.ceil((pingRowsPerDay * retentionHours) / 24);
    const localEstimatedRowsRetained =
      estimatedMonitorRowsRetained + estimatedGpuRowsRetained + estimatedPingRowsRetained;
    const monitorRecordBytes =
      capacity?.quota_reference?.database?.estimated_row_bytes?.monitor_record || ESTIMATED_MONITOR_RECORD_BYTES;
    const gpuSnapshotBytes =
      capacity?.quota_reference?.database?.estimated_row_bytes?.gpu_snapshot || ESTIMATED_GPU_SNAPSHOT_BYTES;
    const pingRecordBytes =
      capacity?.quota_reference?.database?.estimated_row_bytes?.ping_snapshot ||
      capacity?.quota_reference?.database?.estimated_row_bytes?.ping_record ||
      (capacity?.ping_storage_mode === 'snapshots' ? ESTIMATED_PING_SNAPSHOT_BYTES : ESTIMATED_PING_RECORD_BYTES);
    const localEstimatedStorageBytes =
      estimatedMonitorRowsRetained * monitorRecordBytes +
      estimatedGpuRowsRetained * gpuSnapshotBytes +
      estimatedPingRowsRetained * pingRecordBytes;
    const estimatedRowsRetained = hasLocalCapacityEdits
      ? localEstimatedRowsRetained
      : Math.max(localEstimatedRowsRetained, Number(capacity?.estimated_rows_retained || 0));
    const estimatedStorageBytes = hasLocalCapacityEdits
      ? localEstimatedStorageBytes
      : Math.max(localEstimatedStorageBytes, Number(capacity?.estimated_storage_bytes || 0));
    const localHistoryRowsPerDay = monitorWritesPerDay + gpuSnapshotsPerDay + pingRowsPerDay;
    const historyRowsPerDay = hasLocalCapacityEdits
      ? localHistoryRowsPerDay
      : Math.max(localHistoryRowsPerDay, Number(capacity?.total_estimated_business_rows_per_day || 0));
    const hasPingTasks = (capacity?.ping_tasks || []).length > 0;
    const localAgentPingTaskPullsPerDay = Math.ceil(
      (clients * 86400) / (hasPingTasks ? pingRecordPersistIntervalSec : 600),
    );
    const agentPingTaskPullsPerDay = hasLocalCapacityEdits
      ? localAgentPingTaskPullsPerDay
      : Math.max(localAgentPingTaskPullsPerDay, Number(capacity?.agent_ping_task_pulls_per_day || 0));
    const agentBasicInfoReportsPerDay = Math.max(0, Number(capacity?.agent_basic_info_reports_per_day || clients * 48));
    const agentWebsocketConnectsPerDay = Math.max(0, Number(capacity?.agent_websocket_connects_per_day || clients));
    const capacityCountCheckIntervalSec = recordEnabled
      ? estimateCapacityCountCheckIntervalSec(estimatedRowsRetained, recordHighWatermarkRows)
      : 0;
    const capacityCountChecksPerDay =
      recordEnabled && capacityCountCheckIntervalSec > 0 ? Math.ceil(86400 / capacityCountCheckIntervalSec) : 0;

    return {
      clients,
      gpuClients,
      gpuWritesPerDay: gpuSnapshotsPerDay,
      pingWritesPerDay: pingRowsPerDay,
      pingRowsPerDay,
      actualRows,
      cappedRowCounts,
      hasActualRowCounts,
      hasExpiredRowCounts,
      expiredBacklogRows,
      retentionHours,
      sampleIntervalSec,
      idleUploadIntervalSec,
      viewerTtlSec,
      recordPersistIntervalSec,
      pingRecordPersistIntervalSec,
      recordHighWatermarkRows,
      dailyViewMinutes,
      activeSecondsPerDay,
      idleSecondsPerDay,
      monitorWritesPerDay,
      activeMonitorWritesPerDay,
      idleMonitorWritesPerDay,
      activeGpuWritesPerDay,
      idleGpuWritesPerDay,
      pingCoveredClients,
      agentPingTaskPullsPerDay,
      pingResultReportsPerDay,
      agentBasicInfoReportsPerDay,
      agentWebsocketConnectsPerDay,
      capacityCountChecksPerDay,
      historyRowsPerDay,
      estimatedRowsRetained,
      estimatedStorageBytes,
      highWatermarkPercent: (estimatedRowsRetained / recordHighWatermarkRows) * 100,
    };
  }, [capacity, originalSettings, settings]);

  const handleSave = useCallback(async () => {
    if (loading || loadError || saving) throw new Error('设置暂不可用');
    const changedSettings = getChangedSettings(settings, originalSettings);
    const ranges: Record<string, [number, number]> = {
      record_preserve_time: [1, MAX_RETENTION_HOURS],
      ping_record_preserve_time: [1, MAX_RETENTION_HOURS],
      live_poll_active_interval_sec: [3, 300],
      live_poll_idle_interval_sec: [MIN_IDLE_UPLOAD_SEC, 3600],
      live_poll_active_max_duration_sec: [60, 3600],
      record_persist_interval_sec: [3, 3600],
      ping_record_persist_interval_sec: [60, 3600],
      record_high_watermark_rows: [1000, 10000000],
      capacity_daily_view_minutes: [0, 1440],
    };
    for (const [key, raw] of Object.entries(changedSettings)) {
      if (!(key in ranges)) continue;
      const [min, max] = ranges[key];
      if (!raw.trim() || !Number.isInteger(Number(raw)) || Number(raw) < min || Number(raw) > max) {
        const msg = `请输入 ${min} 到 ${max} 之间的整数`;
        toast.error(msg);
        throw new Error(msg);
      }
    }
    const payload = { ...originalSettings, ...changedSettings };
    if (Object.keys(changedSettings).length === 0) {
      toast.info('没有需要保存的改动');
      return;
    }

    setSaving(true);
    try {
      const result = await apiFetch('/admin/settings', {
        method: 'POST',
        body: JSON.stringify(changedSettings),
      });
      if (result.success) {
        setSettings(payload);
        setOriginalSettings(payload);
        setSettingsScope('general', payload);
        window.dispatchEvent(new CustomEvent(LIVE_POLL_SETTINGS_UPDATED_EVENT, { detail: payload }));
        notifyPublicDataUpdated();
      } else {
        throw Error(result.error || '保存失败');
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '保存失败');
      throw error;
    } finally {
      setSaving(false);
    }
  }, [apiFetch, loading, loadError, saving, originalSettings, setSettingsScope, settings]);

  const handleMaintenanceCleanup = useCallback(async () => {
    setCleaning(true);
    try {
      const result = await apiFetch('/admin/maintenance/cleanup', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      if (result.success) {
        const deleted = result.deleted || {};
        const totalDeleted = [
          'records',
          'gpu_records',
          'gpu_snapshots',
          'ping_records',
          'ping_snapshots',
          'audit_logs',
        ].reduce((sum, key) => sum + Number(deleted[key] || 0), 0);
        toast.success(`维护清理完成，删除 ${formatInteger(totalDeleted)} 行历史数据`);
        await refreshCapacity(true);
      } else {
        throw Error(result.error || '维护清理失败');
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '维护清理失败');
      throw error;
    } finally {
      setCleaning(false);
    }
  }, [apiFetch, refreshCapacity]);

  const handleRefreshActualRows = useCallback(async () => {
    setRefreshingCounts(true);
    try {
      const refreshed = await refreshCapacity(true);
      if (refreshed) {
        toast.success('实际行数已刷新');
      } else {
        toast.error('实际行数刷新失败');
      }
    } finally {
      setRefreshingCounts(false);
    }
  }, [refreshCapacity]);

  const headerAction = useMemo(
    () => (
      <GlassActionButton
        material="tinted"
        className="bg-blue-700 text-white"
        icon={<Save />}
        onAction={handleSave}
        pendingLabel="正在保存"
        successLabel="已保存"
        errorLabel="重试"
        resetAfter={1600}
        disabled={loading || saving || loadError || !Object.keys(getChangedSettings(settings, originalSettings)).length}
      >
        保存
      </GlassActionButton>
    ),
    [handleSave, loadError, loading, saving, settings, originalSettings],
  );

  useEffect(() => {
    setAction(headerAction);
    return () => setAction(null);
  }, [headerAction, setAction]);

  if (loading) return <Loading />;
  if (loadError)
    return (
      <div className="sig-empty" role="alert">
        <p>无法读取设置，原有配置未更改。</p>
        <GlassButton
          material="tinted"
          className="bg-blue-600 text-white"
          onClick={() => {
            setLoading(true);
            retry((n) => n + 1);
          }}
        >
          重新加载设置
        </GlassButton>
      </div>
    );

  return (
    <Flex direction="column" gap="4">
      <SettingCard title="采集与记录策略" defaultOpen>
        <div className="general-settings-workspace">
          <section className="general-settings-manual-panel" aria-label="采集参数">
            <div className="general-settings-input-grid">
              <div className="general-setting-span-full general-setting-toggle-row">
                <SettingToggle
                  label="启用数据记录"
                  description="关闭后仅显示实时数据"
                  checked={settings.record_enabled !== 'false'}
                  onCheckedChange={(checked) => updateSetting('record_enabled', checked ? 'true' : 'false')}
                />
              </div>
              <SettingInput
                label="数据保留时间（小时）"
                description="监控和延迟历史最多保留 72 小时"
                value={getSettingValue(
                  settings,
                  'record_preserve_time',
                  getSettingValue(settings, 'ping_record_preserve_time', String(DEFAULT_RETENTION_HOURS)),
                )}
                onChange={updateRetentionHours}
                type="number"
                placeholder="72"
                width="100%"
              />
              <SettingInput
                label="每日观看时间（分钟/天）"
                description="仅用于估算写入量，不改变访问时限"
                value={getSettingValue(settings, 'capacity_daily_view_minutes', String(DEFAULT_DAILY_VIEW_MINUTES))}
                onChange={(value) => updateSetting('capacity_daily_view_minutes', value)}
                type="number"
                placeholder="60"
                width="100%"
              />

              <SettingInput
                label="采集间隔（秒）"
                description="有人查看时，每次采集后立即上传"
                value={getSettingValue(settings, 'live_poll_active_interval_sec', String(DEFAULT_ACTIVE_SAMPLE_SEC))}
                onChange={(value) => updateSetting('live_poll_active_interval_sec', value)}
                type="number"
                placeholder="3"
                width="100%"
              />
              <SettingInput
                label="历史写入间隔（秒）"
                description="两次历史写入的最短间隔"
                value={getSettingValue(settings, 'record_persist_interval_sec', String(DEFAULT_RECORD_PERSIST_SEC))}
                onChange={(value) => updateSetting('record_persist_interval_sec', value)}
                type="number"
                placeholder="120"
                width="100%"
              />
              <SettingInput
                label="Ping 采集与写入间隔（秒）"
                description="执行、上报和保存使用同一间隔，至少 60 秒"
                value={getSettingValue(
                  settings,
                  'ping_record_persist_interval_sec',
                  String(DEFAULT_PING_RECORD_PERSIST_SEC),
                )}
                onChange={(value) => updateSetting('ping_record_persist_interval_sec', value)}
                type="number"
                placeholder="120"
                width="100%"
              />
              <SettingInput
                label="历史记录上限（行）"
                description="监控、GPU 与延迟记录共用此上限"
                value={getSettingValue(
                  settings,
                  'record_high_watermark_rows',
                  String(DEFAULT_RECORD_HIGH_WATERMARK_ROWS),
                )}
                onChange={(value) => updateSetting('record_high_watermark_rows', value)}
                type="number"
                placeholder="450000"
                width="100%"
              />
              <SettingInput
                label="空闲上传间隔（秒）"
                description="无人查看时批量上传，至少 60 秒"
                value={getSettingValue(settings, 'live_poll_idle_interval_sec', String(DEFAULT_IDLE_UPLOAD_SEC))}
                onChange={(value) => updateSetting('live_poll_idle_interval_sec', value)}
                type="number"
                placeholder="120"
                width="100%"
              />
              <SettingInput
                label="连接保活时长（秒）"
                description="前台查看时，连接到期后自动重连"
                value={getSettingValue(settings, 'live_poll_active_max_duration_sec', String(DEFAULT_VIEWER_TTL_SEC))}
                onChange={(value) => updateSetting('live_poll_active_max_duration_sec', value)}
                type="number"
                placeholder="120"
                width="100%"
              />
            </div>
          </section>

          <section className="general-settings-calculated-panel" aria-labelledby="general-settings-calculated-title">
            <Box className="quota-estimate-panel quota-estimate-panel-embedded">
              <Flex align="start" justify="between" gap="3" wrap="wrap" mb="3">
                <Flex direction="column" gap="1" style={{ minWidth: 0, flex: '1 1 360px' }}>
                  <Flex align="center" gap="2">
                    <Gauge size={16} />
                    <Text id="general-settings-calculated-title" size="2" weight="bold">
                      历史数据估算
                    </Text>
                  </Flex>
                  <Text size="1" color="gray" className="quota-reference-line">
                    {capacity
                      ? `预计占用 ${formatBytes(derived.estimatedStorageBytes)}，不含索引和日志`
                      : '暂时没有容量数据'}
                  </Text>
                </Flex>
                <Flex align="center" gap="2" wrap="wrap" className="quota-estimate-actions">
                  <GlassButton
                    material="tinted"
                    className="bg-rose-50 text-rose-700 dark:bg-rose-950 dark:text-rose-200"
                    size="sm"
                    icon={<Database />}
                    onClick={() => setShowCleanup(true)}
                    disabled={cleaning}
                  >
                    维护清理
                  </GlassButton>
                  <GlassButton
                    material="tinted"
                    className="bg-blue-50 text-blue-800 dark:bg-slate-800 dark:text-blue-100"
                    size="sm"
                    icon={<RefreshCw />}
                    onClick={handleRefreshActualRows}
                    disabled={refreshingCounts}
                  >
                    {refreshingCounts ? '刷新中…' : '刷新实际行数'}
                  </GlassButton>
                </Flex>
              </Flex>
              {capacity && (
                <>
                  <div className="quota-estimate-bar-grid">
                    <QuotaBar
                      label="历史高水位"
                      value={`${formatInteger(derived.estimatedRowsRetained)} / ${formatInteger(derived.recordHighWatermarkRows)}`}
                      percent={derived.highWatermarkPercent}
                      caption="接近高水位会暂停历史写入，实时展示继续工作"
                      icon={<HardDrive size={15} />}
                    />
                  </div>
                  <div className="quota-estimate-metric-grid">
                    <div className="quota-estimate-metric-column quota-estimate-metric-column-short">
                      <EstimateMetric label="节点数" value={formatInteger(derived.clients)} density="short" />
                      <EstimateMetric label="GPU 节点" value={formatInteger(derived.gpuClients)} density="short" />
                      <EstimateMetric
                        label="历史行/天"
                        value={formatInteger(derived.historyRowsPerDay)}
                        tone="green"
                        density="short"
                      />
                      <EstimateMetric
                        label="监控行/天"
                        value={formatInteger(derived.monitorWritesPerDay)}
                        tone="green"
                        density="short"
                      />
                      <EstimateMetric
                        label={derived.cappedRowCounts ? '计数下限' : '实际行数'}
                        value={
                          derived.hasActualRowCounts
                            ? `${derived.cappedRowCounts ? '>=' : ''}${formatInteger(derived.actualRows)}`
                            : '未刷新'
                        }
                        tone={derived.cappedRowCounts ? 'amber' : derived.hasActualRowCounts ? 'green' : 'blue'}
                        density="short"
                      />
                      <EstimateMetric label="保留时间" value={`${derived.retentionHours} 小时`} density="short" />
                      <EstimateMetric
                        label="Ping 间隔"
                        value={`${derived.pingRecordPersistIntervalSec} 秒`}
                        density="short"
                      />
                    </div>
                    <div className="quota-estimate-metric-column quota-estimate-metric-column-medium">
                      <EstimateMetric label="每日观看时间" value={`${derived.dailyViewMinutes} 分钟`} tone="blue" />
                      <EstimateMetric label="GPU 快照/天" value={formatInteger(derived.gpuWritesPerDay)} tone="green" />
                      <EstimateMetric
                        label="Ping 快照/天"
                        value={formatInteger(derived.pingWritesPerDay)}
                        tone="green"
                      />
                      <EstimateMetric
                        label="容量检查/天"
                        value={`${formatInteger(derived.capacityCountChecksPerDay)} 次`}
                        tone="purple"
                      />
                      <EstimateMetric
                        label="预计保留行数"
                        value={formatInteger(derived.estimatedRowsRetained)}
                        tone="purple"
                      />
                      <EstimateMetric
                        label="历史高水位"
                        value={`${formatInteger(derived.recordHighWatermarkRows)} 行`}
                        tone={getPercentTone(derived.highWatermarkPercent) === 'red' ? 'red' : 'blue'}
                      />
                      <EstimateMetric
                        label="过期待清理"
                        value={derived.hasExpiredRowCounts ? formatInteger(derived.expiredBacklogRows) : '未刷新'}
                        tone={derived.hasExpiredRowCounts && derived.expiredBacklogRows > 0 ? 'amber' : 'green'}
                      />
                    </div>
                    <div className="quota-estimate-metric-column quota-estimate-metric-column-long">
                      <EstimateMetric
                        label="Agent 任务拉取/天"
                        value={formatInteger(derived.agentPingTaskPullsPerDay)}
                        tone="blue"
                        density="long"
                      />
                      <EstimateMetric
                        label="Ping 结果上报/天"
                        value={formatInteger(derived.pingResultReportsPerDay)}
                        tone="blue"
                        density="long"
                      />
                      <EstimateMetric
                        label="基础信息上报/天"
                        value={formatInteger(derived.agentBasicInfoReportsPerDay)}
                        tone="blue"
                        density="long"
                      />
                      <EstimateMetric
                        label="WebSocket 连接/天"
                        value={formatInteger(derived.agentWebsocketConnectsPerDay)}
                        tone="blue"
                        density="long"
                      />
                      <EstimateMetric
                        label="历史写入间隔"
                        value={`${derived.recordPersistIntervalSec} 秒`}
                        density="long"
                      />
                      <EstimateMetric
                        label="空闲上传间隔"
                        value={`${derived.idleUploadIntervalSec} 秒`}
                        density="long"
                      />
                    </div>
                  </div>
                  <Text size="1" color="gray" style={{ display: 'block', marginTop: 8 }}>
                    历史行数由采样间隔和保留时间决定。
                    {capacity?.row_counts_checked_at
                      ? ` 行数刷新于 ${new Date(capacity.row_counts_checked_at).toLocaleString('zh-CN')}。`
                      : ''}
                    {derived.cappedRowCounts && capacity?.row_counts_limit
                      ? ` 单表计数达到 ${formatInteger(capacity.row_counts_limit)} 后停止，显示为下限。`
                      : ''}
                  </Text>
                </>
              )}
            </Box>
          </section>
        </div>
      </SettingCard>
      <GlassDialog
        alert
        open={showCleanup}
        onOpenChange={(open) => {
          if (!cleaning) setShowCleanup(open);
        }}
      >
        <GlassDialogContent>
          <GlassDialogTitle>清理过期记录？</GlassDialogTitle>
          <GlassDialogDescription>将按当前保留时间删除过期历史和审计记录。此操作无法撤销。</GlassDialogDescription>
          <GlassSlideToConfirm
            onConfirm={async () => {
              await handleMaintenanceCleanup();
              setShowCleanup(false);
            }}
            pendingLabel="清理中"
            successLabel="已清理"
            errorLabel="滑动重试"
          >
            滑动清理过期记录
          </GlassSlideToConfirm>
          <GlassDialogFooter>
            <GlassDialogClose disabled={cleaning}>取消</GlassDialogClose>
          </GlassDialogFooter>
        </GlassDialogContent>
      </GlassDialog>
    </Flex>
  );
}
