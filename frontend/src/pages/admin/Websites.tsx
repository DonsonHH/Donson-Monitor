import { websiteOutcome } from '../../signal/websiteOutcome';
import { Action, FormInput } from '@/signal/Forms';
import { GlassDialog, GlassDialogContent, GlassDialogTitle } from '@/components/liquid-glass/glass-dialog';
import { mergeWebsite, coalesceWebsiteReads } from '../../signal/probeUpdates';
import { useProbeFreshness, awaitingProbe, FallbackStatus, type ProbeState } from '../../signal/websiteState';
import { GlassButton, GlassTabs, GlassButtonGroup, GlassButtonGroupItem } from '@/components/liquid-glass';
import { GlassInput } from '@/components/liquid-glass/glass-input';
import { GlassSelect } from '@/components/liquid-glass/glass-select';
import { Checkbox } from '@/components/liquid-glass/controls/Checkbox';
import { Switch } from '@/components/liquid-glass/controls/Switch';
import { Field, FieldLabel } from '@ui-sdk/react/field';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import {
  SortableContext,
  arrayMove,
  rectSortingStrategy,
  sortableKeyboardCoordinates,
  useSortable,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Badge, Card, Flex, Grid, Table, Text, Tooltip } from '@radix-ui/themes';
import {
  ArrowUpNarrowWide as SortAsc,
  ArrowDownWideNarrow as SortDesc,
  ExternalLink,
  Eye,
  EyeOff,
  Globe2,
  GripVertical,
  Pencil,
  Plus,
  Power,
  RefreshCw,
  Save,
  Search,
  Trash2,
} from 'lucide-react';
import { toast } from '@/components/liquid-glass/glass-toast';
import Loading from '../../components/Loading';
import WebsiteHeartbeatBar from '../../components/WebsiteHeartbeatBar';
import { useApi } from '../../contexts/AuthContext';
import {
  notifyWebsiteMonitorsUpdated,
  subscribeWebsiteMonitorsUpdated,
  type WebsiteMonitorsUpdateDetail,
} from '../../utils/websiteMonitorEvents';

type WebsiteStatus = 'pending' | 'up' | 'down' | 'paused';
type WebsiteMethod = 'GET' | 'HEAD' | 'TCP';
type WebsiteAgentProbeMode = 'off' | 'selected' | 'country_auto';
type WebsiteStatusFilter = 'all' | 'up' | 'down' | 'hidden';
type WebsiteSortKey = 'manual' | 'name' | 'status';
type WebsiteSortDir = 'asc' | 'desc';

const DEFAULT_EXPECTED_STATUS_MIN = 200;
const DEFAULT_EXPECTED_STATUS_MAX = 399;

interface WebsiteMonitor extends ProbeState {
  id: number;
  name: string;
  url: string;
  method: WebsiteMethod;
  expected_status_min: number;
  expected_status_max: number;
  interval_sec: number;
  timeout_sec: number;
  grace_period_sec: number;
  enabled: boolean;
  hidden: boolean;
  /** 对游客隐藏地址：公开出口的 url 返回 null。 */
  hide_url: boolean;
  agent_probe_mode: WebsiteAgentProbeMode;
  agent_probe_clients: string[];
  agent_probe_limit: number;
  agent_probe_status_enabled: boolean;
  status: WebsiteStatus;
  last_checked_at: string | null;
  last_status_code: number | null;
  last_raw_status_code: number | null;
  last_latency_ms: number | null;
  last_effective_reason: string | null;
}

interface WebsiteCheck {
  checked_at: string;
  ok: boolean;
  latency_ms: number | null;
}

type PreviousCheck = WebsiteCheck & { source_type: 'agent' | 'worker'; unversioned: boolean };
function SiteHistory({ id, checks }: { id: number; checks: WebsiteCheck[] }) {
  const apiFetch = useApi();
  const [past, setPast] = useState(false);
  const [pages, setPages] = useState<string[]>([]);
  const [view, setView] = useState<{ checks: PreviousCheck[]; next: string | null } | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, retry] = useState(0);
  const before = pages.at(-1);
  useEffect(() => {
    if (!past) return;
    const controller = new AbortController();
    setView(null);
    setFailed(false);
    apiFetch(`/admin/websites/${id}/history${before ? `?before=${before}` : ''}`, { signal: controller.signal })
      .then(data => {
        if (!Array.isArray(data?.checks)) throw Error();
        if (!controller.signal.aborted) setView(data);
      })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [id, apiFetch, before, past, attempt]);
  return (
    <section className="grid min-w-0 gap-3" aria-label="检查记录">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Text size="2" weight="medium">检查记录</Text>
        <GlassTabs aria-label="检查记录范围" value={past ? 'past' : 'current'}
          onValueChange={(v) => { setPages([]); setView(null); setPast(v === 'past'); }}
          options={[{ value: 'current', label: '当前配置' }, { value: 'past', label: '过往记录' }]} />
      </div>
      {!past ? <WebsiteHeartbeatBar checks={checks} max={60} /> : (
        <>
          <Text size="1" color="gray">过往配置和未记录配置版本的检查，不计入当前可用率。</Text>
          {failed ? <Action onClick={() => retry(n => n + 1)}>重新加载</Action> : !view ? <Loading /> : !view.checks.length ?
            <Text size="2">暂无过往记录</Text> : (
              <>
                <div className="max-h-48 overflow-auto" tabIndex={0} aria-label="过往检查明细">
                  {view.checks.map((row, n) => (
                    <div key={`${row.checked_at}-${n}`} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5 text-xs tabular-nums">
                      <time dateTime={row.checked_at}>{new Date(row.checked_at).toLocaleString('zh-CN', { hour12: false })}</time>
                      <span>{row.source_type === 'agent' ? '探针' : '直检'}</span>
                      <span>{row.unversioned ? '未分版' : '旧配置'}</span>
                      <span className="ml-auto">{row.ok ? '正常' : '失败'} · {row.latency_ms == null ? '—' : `${row.latency_ms} ms`}</span>
                    </div>
                  ))}
                </div>
                {(pages.length > 0 || view.next) && <Flex gap="2" align="center" justify="between">
                  <Action disabled={!pages.length} onClick={() => setPages(p => p.slice(0,-1))}>较新</Action>
                  <Text size="1">第 {pages.length + 1} 页</Text>
                  <Action disabled={!view.next} onClick={() => { if (view.next) setPages(p => [...p,view.next!]); }}>更早</Action>
                </Flex>}
              </>
            )}
        </>
      )}
    </section>
  );
}

interface ClientLite {
  uuid: string;
  name: string;
  region?: string;
}

const emptyForm = {
  name: '',
  url: 'https://',
  method: 'GET' as WebsiteMethod,
  expected_status_min: DEFAULT_EXPECTED_STATUS_MIN,
  expected_status_max: DEFAULT_EXPECTED_STATUS_MAX,
  interval_sec: 120,
  timeout_sec: 10,
  grace_period_sec: 180,
  enabled: true,
  hidden: false,
  hide_url: false,
  agent_probe_mode: 'country_auto' as WebsiteAgentProbeMode,
  agent_probe_clients: [] as string[],
  agent_probe_limit: 3,
  agent_probe_status_enabled: true,
};

function statusLabel(status: WebsiteStatus) {
  if (status === 'up') return '正常';
  if (status === 'down') return '失效';
  if (status === 'paused') return '暂停';
  return '等待';
}

function statusColor(status: WebsiteStatus) {
  if (status === 'up') return 'green';
  if (status === 'down') return 'red';
  return 'gray';
}

function formatTime(value: string | null) {
  return value ? new Date(value).toLocaleString() : '-';
}

function effectiveReasonLabel(value: string | null) {
  if (value === 'probe_expired') return '探针结果已过期，等待复核';
  if (value === 'probe_success') return '远端探针正常';
  if (value === 'probe_failed') return '远端探针异常';
  if (value === 'tcp_connect') return 'TCP 端口可连接';
  if (value === 'reachable_challenge') return '目标可达，返回风控/挑战响应';
  if (value === 'status_in_expected_range') return '原始状态码在正常范围内';
  if (value === 'http_status_mismatch') return '原始状态码不在正常范围内';
  if (value === 'timeout') return '检测超时';
  if (value === 'unsafe_redirect') return '安全检查已阻止跳转，请核对目标地址';
  if (value === 'unsafe_host') return '目标地址受限，请核对网址';
  if (value === 'dns_error') return 'DNS 解析失败';
  if (value === 'tls_error') return 'TLS/证书错误';
  if (value === 'network_error') return '网络错误';
  return '暂无判定原因';
}

function rawStatusLabel(monitor: WebsiteMonitor) {
  const issue = websiteOutcome(monitor);
  if (issue) return issue;
  if (monitor.status === 'paused' || monitor.status === 'pending') return '—';
  if (monitor.method === 'TCP') {
    if (monitor.last_latency_ms == null) return '-';
    return monitor.status === 'up' ? 'TCP 可达' : effectiveReasonLabel(monitor.last_effective_reason);
  }
  const statusCode = monitor.last_raw_status_code ?? monitor.last_status_code;
  return statusCode == null ? '-' : `HTTP ${statusCode}`;
}

function assertSuccess(result: unknown, fallback: string) {
  const data = result as { success?: boolean; error?: string } | null;
  if (!data?.success) throw new Error(data?.error || fallback);
}

function applyWebsiteMonitorUpdate(
  current: WebsiteMonitor[],
  detail?: WebsiteMonitorsUpdateDetail | true,
): WebsiteMonitor[] | null {
  if (!detail || detail === true) return null;
  const remove = new Set((detail.remove || []).map(Number).filter((id) => Number.isInteger(id) && id > 0));
  const byId = new Map(current.filter((monitor) => !remove.has(monitor.id)).map((monitor) => [monitor.id, monitor]));
  for (const raw of detail.upsert || []) {
    if (!raw || typeof raw !== 'object') continue;
    const monitor = raw as Partial<WebsiteMonitor>;
    const id = Number(monitor.id);
    if (!Number.isInteger(id) || id <= 0) continue;
    byId.set(id, mergeWebsite(byId.get(id), { ...monitor, id }) as WebsiteMonitor);
  }
  const next = [...byId.values()];
  if (detail.reorder?.length) {
    const order = new Map(detail.reorder.map((id, index) => [Number(id), index]));
    next.sort((a, b) => (order.get(a.id) ?? next.length) - (order.get(b.id) ?? next.length));
  }
  return next;
}

interface SortableWebsiteRowProps {
  monitor: WebsiteMonitor;
  selected: boolean;
  dragDisabled: boolean;
  onSelect: (id: number) => void;
  onCheck: (monitor: WebsiteMonitor) => void;
  onVisibility: (monitor: WebsiteMonitor, hidden: boolean) => void;
  onEnabled: (monitor: WebsiteMonitor, enabled: boolean) => void;
  onEdit: (monitor: WebsiteMonitor) => void;
  onRemove: (monitor: WebsiteMonitor) => void;
}

function SortableWebsiteRow({
  monitor,
  selected,
  dragDisabled,
  onSelect,
  onCheck,
  onVisibility,
  onEnabled,
  onEdit,
  onRemove,
}: SortableWebsiteRowProps) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: monitor.id,
    disabled: dragDisabled,
  });

  const rowStyle = {
    opacity: isDragging ? 0.72 : 1,
    transform: CSS.Transform.toString(transform),
    transition,
    position: 'relative' as const,
    zIndex: isDragging ? 2 : 0,
  };

  return (
    <Table.Row
      ref={setNodeRef}
      className={`admin-table-row admin-website-table-row${selected ? ' is-selected' : ''}`}
      style={rowStyle}
    >
      <Table.Cell className="admin-website-control-cell">
        <Flex className="admin-website-row-controls" align="center" gap="1">
          <Tooltip content={dragDisabled ? '切到手动排序后可拖拽' : '拖拽排序'}>
            <button
              type="button"
              className="admin-row-drag-handle"
              aria-label={`拖拽排序 ${monitor.name}`}
              disabled={dragDisabled}
              {...attributes}
              {...listeners}
            >
              <GripVertical size={15} />
            </button>
          </Tooltip>
          <div className="sig-select-item">
            <Checkbox
              size="sm"
              label={'选择 ' + monitor.name}
              checked={selected}
              onChange={() => onSelect(monitor.id)}
            />
          </div>
        </Flex>
      </Table.Cell>
      <Table.RowHeaderCell className="admin-website-name-cell">
        <Flex align="center" gap="2">
          <span className={`website-status-dot is-${monitor.status}`} />
          <Text weight="bold" className="admin-website-name-text">
            {monitor.name}
          </Text>
        </Flex>
      </Table.RowHeaderCell>
      <Table.Cell className="admin-website-url-cell">
        <a className="admin-website-url" href={monitor.url} title={monitor.url} target="_blank" rel="noopener noreferrer">
          {monitor.url}
          <ExternalLink size={12} aria-hidden="true" />
        </a>
      </Table.Cell>
      <Table.Cell className="admin-website-status-cell">
        <Badge color={statusColor(monitor.status)} variant="soft">
          {awaitingProbe(monitor) ? '等待复核' : statusLabel(monitor.status)}
        </Badge>
        <FallbackStatus site={monitor} compact />
      </Table.Cell>
      <Table.Cell className="admin-website-raw-cell" title={effectiveReasonLabel(monitor.last_effective_reason)}>
        {rawStatusLabel(monitor)}
      </Table.Cell>
      <Table.Cell className="admin-website-interval-cell">{monitor.interval_sec}s</Table.Cell>
      <Table.Cell className="admin-website-checked-cell">{formatTime(monitor.last_checked_at)}</Table.Cell>
      <Table.Cell className="admin-website-visibility-cell">{monitor.hidden ? '对游客隐藏' : '公开'}</Table.Cell>
      <Table.Cell className="admin-website-actions-cell">
        <GlassButtonGroup
          aria-label={'管理 ' + monitor.name}
          size="sm"
          material="tinted"
          className="bg-slate-100 text-slate-800 dark:bg-slate-800 dark:text-slate-100"
        >
          <GlassButtonGroupItem
            aria-label={monitor.probe_priority ? '立即备用检查' : '立即检测'}
            title={monitor.probe_priority ? '立即备用检查' : '立即检测'}
            onClick={() => onCheck(monitor)}
          >
            <RefreshCw />
          </GlassButtonGroupItem>
          <GlassButtonGroupItem
            aria-label={monitor.hidden ? '公开' : '隐藏'}
            title={monitor.hidden ? '公开' : '隐藏'}
            onClick={() => onVisibility(monitor, !monitor.hidden)}
          >
            {monitor.hidden ? <Eye /> : <EyeOff />}
          </GlassButtonGroupItem>
          <GlassButtonGroupItem
            aria-label={monitor.enabled ? '停用' : '启用'}
            title={monitor.enabled ? '停用' : '启用'}
            onClick={() => onEnabled(monitor, !monitor.enabled)}
          >
            <Power />
          </GlassButtonGroupItem>
          <GlassButtonGroupItem aria-label="编辑" title="编辑" onClick={() => onEdit(monitor)}>
            <Pencil />
          </GlassButtonGroupItem>
          <GlassButtonGroupItem
            aria-label="删除"
            title="删除"
            className="text-red-600 dark:text-red-400"
            onClick={() => onRemove(monitor)}
          >
            <Trash2 />
          </GlassButtonGroupItem>
        </GlassButtonGroup>
      </Table.Cell>
    </Table.Row>
  );
}

function SortableWebsiteCard({
  monitor,
  selected,
  dragDisabled,
  onSelect,
  onCheck,
  onVisibility,
  onEnabled,
  onEdit,
  onRemove,
}: SortableWebsiteRowProps) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: monitor.id,
    disabled: dragDisabled,
  });

  const cardStyle = {
    opacity: isDragging ? 0.72 : 1,
    transform: CSS.Transform.toString(transform),
    transition,
  };

  return (
    <div ref={setNodeRef} className={`admin-website-card-shell${isDragging ? ' is-dragging' : ''}`} style={cardStyle}>
      <Card className={`admin-node-card admin-website-card${selected ? ' is-selected' : ''}`}>
        <div className="admin-website-card-header">
          <div className="admin-node-card-controls">
            <Tooltip content={dragDisabled ? '切到手动排序后可拖拽' : '拖拽排序'}>
              <button
                type="button"
                className="admin-row-drag-handle"
                aria-label={`拖拽排序 ${monitor.name}`}
                disabled={dragDisabled}
                {...attributes}
                {...listeners}
              >
                <GripVertical size={15} />
              </button>
            </Tooltip>
            <div className="sig-select-item">
              <Checkbox
                size="sm"
                label={'选择 ' + monitor.name}
                checked={selected}
                onChange={() => onSelect(monitor.id)}
              />
            </div>
          </div>

          <div className="admin-website-card-title">
            <Flex align="center" gap="2">
              <span className={`website-status-dot is-${monitor.status}`} />
              <Text weight="bold" className="admin-website-name-text">
                {monitor.name}
              </Text>
            </Flex>
            <Flex className="admin-node-card-badges" align="center" gap="1" wrap="wrap">
              <Badge color={statusColor(monitor.status)} variant="soft">
                {awaitingProbe(monitor) ? '等待复核' : statusLabel(monitor.status)}
              </Badge>
              <FallbackStatus site={monitor} compact />
              <Badge color={monitor.enabled ? 'green' : 'gray'} variant="soft">
                {monitor.enabled ? '启用' : '停用'}
              </Badge>
              {monitor.hidden && (
                <Badge color="orange" variant="soft">
                  隐藏
                </Badge>
              )}
            </Flex>
          </div>

          <GlassButtonGroup
            aria-label={'管理 ' + monitor.name}
            size="sm"
            material="tinted"
            className="bg-slate-100 text-slate-800 dark:bg-slate-800 dark:text-slate-100"
          >
            <GlassButtonGroupItem
              aria-label={monitor.probe_priority ? '立即备用检查' : '立即检测'}
              onClick={() => onCheck(monitor)}
            >
              <RefreshCw />
            </GlassButtonGroupItem>
            <GlassButtonGroupItem
              aria-label={monitor.hidden ? '公开' : '隐藏'}
              onClick={() => onVisibility(monitor, !monitor.hidden)}
            >
              {monitor.hidden ? <Eye /> : <EyeOff />}
            </GlassButtonGroupItem>
            <GlassButtonGroupItem
              aria-label={monitor.enabled ? '停用' : '启用'}
              onClick={() => onEnabled(monitor, !monitor.enabled)}
            >
              <Power />
            </GlassButtonGroupItem>
            <GlassButtonGroupItem aria-label="编辑" onClick={() => onEdit(monitor)}>
              <Pencil />
            </GlassButtonGroupItem>
            <GlassButtonGroupItem
              aria-label="删除"
              className="text-red-600 dark:text-red-400"
              onClick={() => onRemove(monitor)}
            >
              <Trash2 />
            </GlassButtonGroupItem>
          </GlassButtonGroup>
        </div>

        <div className="admin-website-card-body">
          <a
            className="admin-website-url admin-website-card-url"
            href={monitor.url}
            target="_blank"
            rel="noopener noreferrer"
          >
            {monitor.url}
            <ExternalLink size={12} aria-hidden="true" />
          </a>
          <div className="admin-website-card-meta-grid">
            <div className="admin-node-card-meta">
              <Text className="admin-node-card-section-label" size="1" weight="bold">
                检测结果
              </Text>
              <Text size="1" title={effectiveReasonLabel(monitor.last_effective_reason)}>
                {rawStatusLabel(monitor)}
              </Text>
            </div>
            <div className="admin-node-card-meta">
              <Text className="admin-node-card-section-label" size="1" weight="bold">
                检测
              </Text>
              <Text size="1">{monitor.interval_sec}s</Text>
            </div>
            <div className="admin-node-card-meta">
              <Text className="admin-node-card-section-label" size="1" weight="bold">
                最近检测
              </Text>
              <Text size="1">{formatTime(monitor.last_checked_at)}</Text>
            </div>
            <div className="admin-node-card-meta">
              <Text className="admin-node-card-section-label" size="1" weight="bold">
                显示
              </Text>
              <Text size="1">{monitor.hidden ? '对游客隐藏' : '公开'}</Text>
            </div>
          </div>
        </div>
      </Card>
    </div>
  );
}

export default function AdminWebsites() {
  const apiFetch = useApi();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [rawMonitors, setMonitors] = useState<WebsiteMonitor[]>([]);
  const freshRequest = useRef<() => void>(() => {});
  const monitors = useProbeFreshness(rawMonitors, () => freshRequest.current());
  const [clients, setClients] = useState<ClientLite[]>([]);
  const [clientsLoaded, setClientsLoaded] = useState(false);
  const [checks, setChecks] = useState<WebsiteCheck[]>([]);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<WebsiteStatusFilter>('all');
  const [sortKey, setSortKey] = useState<WebsiteSortKey>('manual');
  const [sortDir, setSortDir] = useState<WebsiteSortDir>('asc');
  const [editOpen, setEditOpen] = useState(false);
  const [editMonitor, setEditMonitor] = useState<WebsiteMonitor | null>(null);
  const [deleteMonitor, setDeleteMonitor] = useState<WebsiteMonitor | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [form, setForm] = useState(emptyForm);
  const [selectedWebsites, setSelectedWebsites] = useState<number[]>([]);
  const [isMobile, setIsMobile] = useState(
    () => typeof window !== 'undefined' && window.matchMedia('(max-width: 1279px)').matches,
  );

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const statusFiltered = monitors.filter((monitor) => {
      if (statusFilter === 'up') return monitor.status === 'up';
      if (statusFilter === 'down') return monitor.status === 'down';
      if (statusFilter === 'hidden') return monitor.hidden;
      return true;
    });
    const searched = needle
      ? statusFiltered.filter((monitor) => `${monitor.name} ${monitor.url}`.toLowerCase().includes(needle))
      : statusFiltered;
    if (sortKey === 'manual') return searched;
    return [...searched].sort((a, b) => {
      const left = sortKey === 'name' ? a.name : a.status;
      const right = sortKey === 'name' ? b.name : b.status;
      const result = left.localeCompare(right, 'zh-Hans-CN');
      return sortDir === 'asc' ? result : -result;
    });
  }, [monitors, search, sortDir, sortKey, statusFilter]);
  const filteredIds = useMemo(() => filtered.map((monitor) => monitor.id), [filtered]);
  const dragDisabled = sortKey !== 'manual' || Boolean(search.trim()) || statusFilter !== 'all';
  const selectedVisibleCount = useMemo(() => {
    const visible = new Set(filteredIds);
    return selectedWebsites.filter((id) => visible.has(id)).length;
  }, [filteredIds, selectedWebsites]);
  const allFilteredSelected = filtered.length > 0 && selectedVisibleCount === filtered.length;

  const overview = useMemo(
    () => ({
      total: monitors.length,
      up: monitors.filter((monitor) => monitor.status === 'up').length,
      down: monitors.filter((monitor) => monitor.status === 'down').length,
      hidden: monitors.filter((monitor) => monitor.hidden).length,
    }),
    [monitors],
  );

  const loadMonitors = async (refresh = false) => {
    const data = await apiFetch(refresh ? '/admin/websites?refresh=1' : '/admin/websites');
    const list = Array.isArray(data) ? (data as WebsiteMonitor[]) : [];
    setMonitors(list);
  };

  const [historyRevision, refreshHistory] = useState(0);

  const ensureClients = async () => {
    if (clientsLoaded) return;
    const data = await apiFetch('/admin/clients');
    if (Array.isArray(data)) {
      setClients(data as ClientLite[]);
      setClientsLoaded(true);
    }
  };

  useEffect(() => {
    loadMonitors()
      .catch((error: unknown) => toast.error(error instanceof Error ? error.message : '加载失败'))
      .finally(() => setLoading(false));
    const reads = coalesceWebsiteReads(async () => {
      try {
        await loadMonitors(true);
      } catch {
        toast.error('网站状态暂时无法刷新');
      }
    });
    freshRequest.current = reads.request;
    const unsubscribe = subscribeWebsiteMonitorsUpdated((detail) => {
      if (detail && detail !== true) {
        setMonitors((current) => applyWebsiteMonitorUpdate(current, detail) || current);
        return;
      }
      reads.request();
    });
    const timer = window.setInterval(() => {
      if (!document.hidden) reads.request();
    }, 120000);
    return () => {
      unsubscribe();
      reads.close();
      clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (!editOpen || !editMonitor) return;
    const controller = new AbortController();
    apiFetch(`/admin/websites/${editMonitor.id}/checks?limit=60`, { signal: controller.signal })
      .then((rows) => {
        if (!controller.signal.aborted) setChecks(Array.isArray(rows) ? rows : []);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setChecks([]);
          toast.error('无法加载检查记录');
        }
      });
    return () => controller.abort();
  }, [apiFetch, editOpen, editMonitor?.id, historyRevision]);

  useEffect(() => {
    const media = window.matchMedia('(max-width: 1279px)');
    const updateMobile = () => setIsMobile(media.matches);
    updateMobile();
    media.addEventListener('change', updateMobile);
    return () => media.removeEventListener('change', updateMobile);
  }, []);

  const update = (key: keyof typeof emptyForm, value: string | number | boolean | string[]) => {
    setForm((prev) => ({ ...prev, [key]: value }));
  };

  const toggleAgentProbeClient = (uuid: string, checked: boolean | 'indeterminate') => {
    setForm((prev) => {
      const current = new Set(prev.agent_probe_clients);
      if (checked === true) current.add(uuid);
      else current.delete(uuid);
      return { ...prev, agent_probe_clients: Array.from(current) };
    });
  };

  const updateMethod = (method: WebsiteMethod) => {
    setForm((prev) => ({
      ...prev,
      method,
      url:
        method === 'TCP' && prev.url === 'https://'
          ? 'tcp://'
          : method !== 'TCP' && prev.url === 'tcp://'
            ? 'https://'
            : prev.url,
    }));
  };

  const openEdit = (monitor: WebsiteMonitor | null) => {
    ensureClients().catch((error: unknown) => toast.error(error instanceof Error ? error.message : '服务列表加载失败'));
    setEditMonitor(monitor);
    setForm(
      monitor
        ? {
            name: monitor.name,
            url: monitor.url,
            method: monitor.method,
            expected_status_min: monitor.expected_status_min,
            expected_status_max: monitor.expected_status_max,
            interval_sec: monitor.interval_sec,
            timeout_sec: monitor.timeout_sec,
            grace_period_sec: monitor.grace_period_sec,
            enabled: monitor.enabled,
            hidden: monitor.hidden,
            hide_url: Boolean(monitor.hide_url),
            agent_probe_mode: monitor.agent_probe_mode || 'off',
            agent_probe_clients: Array.isArray(monitor.agent_probe_clients) ? monitor.agent_probe_clients : [],
            agent_probe_limit: monitor.agent_probe_limit || 3,
            agent_probe_status_enabled: Boolean(monitor.agent_probe_status_enabled),
          }
        : emptyForm,
    );
    setChecks([]);
    setEditOpen(true);
  };

  const save = async () => {
    const numericValues =
      form.method === 'TCP'
        ? [form.interval_sec, form.timeout_sec, form.grace_period_sec]
        : [
            form.expected_status_min,
            form.expected_status_max,
            form.interval_sec,
            form.timeout_sec,
            form.grace_period_sec,
          ];
    if (!form.name.trim() || !form.url.trim()) {
      toast.error(form.method === 'TCP' ? '请输入名称和 TCP 地址' : '请输入名称和网址');
      return;
    }
    if (numericValues.some((value) => !Number.isFinite(value) || value <= 0)) {
      toast.error('检测参数必须大于 0');
      return;
    }
    if (form.method !== 'TCP' && form.expected_status_min > form.expected_status_max) {
      toast.error('最小状态码不能大于最大状态码');
      return;
    }
    setSaving(true);
    try {
      const payload = { ...form, name: form.name.trim(), url: form.url.trim() };
      const result = editMonitor
        ? await apiFetch('/admin/websites/edit', {
            method: 'POST',
            body: JSON.stringify({ id: editMonitor.id, ...payload }),
          })
        : await apiFetch('/admin/websites/add', { method: 'POST', body: JSON.stringify(payload) });
      assertSuccess(result, '保存失败');
      const savedMonitor = (result as { monitor?: WebsiteMonitor }).monitor;
      setMonitors((current) => {
        if (editMonitor) {
          return current.map((monitor) =>
            monitor.id === editMonitor.id ? mergeWebsite(monitor, savedMonitor || payload) : monitor,
          );
        }
        return savedMonitor ? [...current, savedMonitor] : current;
      });
      toast.success(editMonitor ? '已保存' : '已添加');
      setEditOpen(false);
      notifyWebsiteMonitorsUpdated(savedMonitor ? { upsert: [savedMonitor] } : true);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const setVisibility = async (monitor: WebsiteMonitor, hidden: boolean) => {
    const result = await apiFetch('/admin/websites/visibility', {
      method: 'POST',
      body: JSON.stringify({ id: monitor.id, hidden }),
    });
    assertSuccess(result, '设置失败');
    setMonitors((current) => current.map((item) => (item.id === monitor.id ? { ...item, hidden } : item)));
    notifyWebsiteMonitorsUpdated({ upsert: [{ ...monitor, hidden }] });
  };

  const setEnabled = async (monitor: WebsiteMonitor, enabled: boolean) => {
    const result = await apiFetch('/admin/websites/enabled', {
      method: 'POST',
      body: JSON.stringify({ id: monitor.id, enabled }),
    });
    assertSuccess(result, '设置失败');
    setMonitors((current) =>
      current.map((item) =>
        item.id === monitor.id
          ? {
              ...item,
              enabled,
              status: enabled && item.status === 'paused' ? 'pending' : !enabled ? 'paused' : item.status,
            }
          : item,
      ),
    );
    notifyWebsiteMonitorsUpdated({
      upsert: [
        {
          ...monitor,
          enabled,
          status: enabled && monitor.status === 'paused' ? 'pending' : !enabled ? 'paused' : monitor.status,
        },
      ],
    });
    freshRequest.current();
  };

  const toggleSelect = (id: number) => {
    setSelectedWebsites((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  };

  const toggleSelectAll = () => {
    const visible = new Set(filteredIds);
    setSelectedWebsites((prev) => {
      if (filteredIds.length > 0 && filteredIds.every((id) => prev.includes(id))) {
        return prev.filter((id) => !visible.has(id));
      }
      return Array.from(new Set([...prev, ...filteredIds]));
    });
  };

  const setSelectedVisibility = async (hidden: boolean) => {
    const targets = monitors.filter((monitor) => selectedWebsites.includes(monitor.id));
    try {
      await Promise.all(
        targets.map((monitor) =>
          apiFetch('/admin/websites/visibility', {
            method: 'POST',
            body: JSON.stringify({ id: monitor.id, hidden }),
          }).then((result) => assertSuccess(result, '设置失败')),
        ),
      );
      toast.success(`已${hidden ? '隐藏' : '公开'} ${targets.length} 个网站`);
      setSelectedWebsites([]);
      const ids = new Set(targets.map((monitor) => monitor.id));
      setMonitors((current) => current.map((monitor) => (ids.has(monitor.id) ? { ...monitor, hidden } : monitor)));
      notifyWebsiteMonitorsUpdated({
        upsert: targets.map((monitor) => ({ ...monitor, hidden })),
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '设置失败');
    }
  };

  const handleDragEnd = async (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id || dragDisabled) return;

    const oldIndex = monitors.findIndex((monitor) => monitor.id === Number(active.id));
    const newIndex = monitors.findIndex((monitor) => monitor.id === Number(over.id));
    if (oldIndex < 0 || newIndex < 0) return;

    const previousMonitors = monitors;
    const nextMonitors = arrayMove(monitors, oldIndex, newIndex).map((monitor, index) => ({
      ...monitor,
      sort_order: index + 1,
    }));
    setMonitors(nextMonitors);

    try {
      const result = await apiFetch('/admin/websites/reorder', {
        method: 'POST',
        body: JSON.stringify({ ids: nextMonitors.map((monitor) => monitor.id) }),
      });
      assertSuccess(result, '排序失败');
      toast.success('网站排序已更新');
      notifyWebsiteMonitorsUpdated({ upsert: nextMonitors, reorder: nextMonitors.map((monitor) => monitor.id) });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '排序失败');
      setMonitors(previousMonitors);
      await loadMonitors();
    }
  };

  const remove = async (monitor: WebsiteMonitor) => {
    setDeleting(true);
    try {
      const result = await apiFetch('/admin/websites/delete', {
        method: 'POST',
        body: JSON.stringify({ id: monitor.id }),
      });
      assertSuccess(result, '删除失败');
      toast.success('已删除');
      setEditOpen(false);
      setDeleteMonitor(null);
      setMonitors((current) => current.filter((item) => item.id !== monitor.id));
      setSelectedWebsites((current) => current.filter((id) => id !== monitor.id));
      notifyWebsiteMonitorsUpdated({ remove: [monitor.id] });
    } finally {
      setDeleting(false);
    }
  };

  const checkNow = async (monitor: WebsiteMonitor) => {
    const result = await apiFetch(`/admin/websites/${monitor.id}/check`, { method: 'POST', body: JSON.stringify({}) });
    assertSuccess(result, '检测失败');
    const updatedMonitor = (result as { monitor?: WebsiteMonitor }).monitor;
    if (updatedMonitor) {
      setMonitors((current) =>
        current.map((item) => (item.id === updatedMonitor.id ? mergeWebsite(item, updatedMonitor) : item)),
      );
    }
    if (updatedMonitor?.probe_priority && updatedMonitor.fallback_check?.ok === false)
      toast.warning('备用检查异常，主状态以远端探针为准');
    else toast.success('检测完成');
    if (editOpen && editMonitor?.id === monitor.id) refreshHistory((n) => n + 1);
    notifyWebsiteMonitorsUpdated(updatedMonitor ? { upsert: [updatedMonitor] } : true);
  };

  if (loading) return <Loading />;

  return (
    <Flex className="admin-websites-page" direction="column" gap="3">
      <Flex className="admin-parent-title-row admin-server-title-row" justify="between" align="center" mb="3">
        <Flex align="center" gap="2">
          <Globe2 size={20} />
          <Text size="5" weight="bold">
            网站
          </Text>
        </Flex>
        <div className="sig-page-action">
          <GlassButton
            material="tinted"
            className="bg-blue-700 text-white"
            icon={<Plus />}
            onClick={() => openEdit(null)}
          >
            添加网站
          </GlassButton>
        </div>
        <section className="admin-page-hero admin-server-overview-hero admin-website-overview-hero">
          <div className="admin-overview-strip">
            <div className="admin-overview-item">
              <Flex align="center" gap="2" className="admin-overview-line">
                <Text size="2">全部</Text>
                <Text size="4" weight="bold">
                  {overview.total}
                </Text>
              </Flex>
            </div>
            <div className="admin-overview-item">
              <Flex align="center" gap="2" className="admin-overview-line">
                <Text size="2">正常</Text>
                <Text size="4" weight="bold">
                  {overview.up}
                </Text>
              </Flex>
            </div>
            <div className="admin-overview-item">
              <Flex align="center" gap="2" className="admin-overview-line">
                <Text size="2">失效</Text>
                <Text size="4" weight="bold">
                  {overview.down}
                </Text>
              </Flex>
            </div>
            <div className="admin-overview-item">
              <Flex align="center" gap="2" className="admin-overview-line">
                <Text size="2">隐藏</Text>
                <Text size="4" weight="bold">
                  {overview.hidden}
                </Text>
              </Flex>
            </div>
          </div>
        </section>
      </Flex>

      <section className="sig-admin-filter">
        <div className="sig-admin-primary sig-website-tools">
          <GlassTabs
            aria-label="网站状态"
            value={statusFilter}
            onValueChange={(value) => setStatusFilter(value as WebsiteStatusFilter)}
            options={[
              { value: 'all', label: '全部' },
              { value: 'up', label: '正常' },
              { value: 'down', label: '失效' },
              { value: 'hidden', label: '隐藏' },
            ]}
          />
          <Flex className="sig-admin-query" gap="2" align="center">
            <Field className="min-w-0 flex-1">
              <FieldLabel className="sr-only">查找网站</FieldLabel>
              <GlassInput
                material="tinted"
                className="w-full bg-slate-100 text-slate-900 dark:bg-slate-800 dark:text-slate-100"
                start={<Search />}
                placeholder="查找网站"
                value={search}
                onValueChange={setSearch}
                clearLabel="清空搜索"
              />
            </Field>
            <GlassButton
              aria-label="刷新网站"
              material="tinted"
              className="w-10 !px-0 bg-slate-100 text-slate-800 dark:bg-slate-800 dark:text-slate-100"
              icon={<RefreshCw />}
              onClick={() =>
                loadMonitors(true).catch((error: unknown) => {
                  toast.error(error instanceof Error ? error.message : '加载失败');
                })
              }
            />
          </Flex>
          <Flex className="sig-admin-sort" align="center" gap="2">
            <GlassTabs
              aria-label="网站排序"
              value={sortKey}
              onValueChange={(value) => setSortKey(value as WebsiteSortKey)}
              options={[
                { value: 'manual', label: '手动' },
                { value: 'name', label: '名称' },
                { value: 'status', label: '状态' },
              ]}
            />
            <GlassButton
              material="tinted"
              className="w-10 !px-0 bg-slate-100 text-slate-800 dark:bg-slate-800 dark:text-slate-100"
              aria-label={sortDir === 'asc' ? '切换为降序' : '切换为升序'}
              icon={sortDir === 'asc' ? <SortAsc /> : <SortDesc />}
              disabled={sortKey === 'manual'}
              onClick={() => setSortDir((v) => (v === 'asc' ? 'desc' : 'asc'))}
            />
          </Flex>
        </div>
      </section>

      <Card className="admin-node-card-panel admin-website-table-card">
        {(isMobile || selectedWebsites.length > 0 || filtered.length !== overview.total) && (
        <Flex className="admin-node-card-panel-header" justify="between" align="center" gap="2" wrap="wrap">
          <Flex align="center" gap="2" wrap="wrap">
            {selectedWebsites.length > 0 && (
              <Flex className="admin-selection-inline admin-website-selection-inline" gap="2" align="center">
                <Badge variant="soft" color="blue">
                  已选 {selectedWebsites.length}
                </Badge>
                {selectedVisibleCount !== selectedWebsites.length && (
                  <Text size="1" color="gray">
                    当前结果 {selectedVisibleCount}
                  </Text>
                )}
                <Action onClick={() => setSelectedVisibility(true)} icon={<EyeOff />} tone="normal">
                  隐藏
                </Action>
                <Action onClick={() => setSelectedVisibility(false)} icon={<Eye />} tone="normal">
                  公开
                </Action>
                <Action onClick={() => setSelectedWebsites([])} tone="normal">
                  清除
                </Action>
              </Flex>
            )}
            {filtered.length !== overview.total && <Text size="1" color="gray">匹配 {filtered.length} 个</Text>}
            {isMobile && <Checkbox label="全选" size="sm" checked={allFilteredSelected} onChange={toggleSelectAll} />}
          </Flex>
        </Flex>
        )}
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
          <SortableContext items={filteredIds} strategy={rectSortingStrategy}>
            {isMobile ? (
              <div className="admin-website-card-grid">
                {filtered.map((monitor) => (
                  <SortableWebsiteCard
                    key={monitor.id}
                    monitor={monitor}
                    selected={selectedWebsites.includes(monitor.id)}
                    dragDisabled={dragDisabled}
                    onSelect={toggleSelect}
                    onCheck={(target) =>
                      checkNow(target).catch((error: unknown) =>
                        toast.error(error instanceof Error ? error.message : '检测失败'),
                      )
                    }
                    onVisibility={(target, hidden) =>
                      setVisibility(target, hidden).catch((error: unknown) =>
                        toast.error(error instanceof Error ? error.message : '设置失败'),
                      )
                    }
                    onEnabled={(target, enabled) =>
                      setEnabled(target, enabled).catch((error: unknown) =>
                        toast.error(error instanceof Error ? error.message : '设置失败'),
                      )
                    }
                    onEdit={openEdit}
                    onRemove={setDeleteMonitor}
                  />
                ))}
              </div>
            ) : (
              <div className="admin-website-table-wrap">
                <Table.Root>
                  <Table.Header>
                    <Table.Row>
                      <Table.ColumnHeaderCell className="admin-website-control-cell">
                        <div className="sig-select-item">
                          <Checkbox
                            size="sm"
                            label="全选网站"
                            checked={allFilteredSelected}
                            onChange={toggleSelectAll}
                          />
                        </div>
                      </Table.ColumnHeaderCell>
                      <Table.ColumnHeaderCell className="admin-website-name-cell">名称</Table.ColumnHeaderCell>
                      <Table.ColumnHeaderCell className="admin-website-url-cell">网址</Table.ColumnHeaderCell>
                      <Table.ColumnHeaderCell className="admin-website-status-cell">状态</Table.ColumnHeaderCell>
                      <Table.ColumnHeaderCell className="admin-website-raw-cell">检测结果</Table.ColumnHeaderCell>
                      <Table.ColumnHeaderCell className="admin-website-interval-cell">检测</Table.ColumnHeaderCell>
                      <Table.ColumnHeaderCell className="admin-website-checked-cell">最近检测</Table.ColumnHeaderCell>
                      <Table.ColumnHeaderCell className="admin-website-visibility-cell">显示</Table.ColumnHeaderCell>
                      <Table.ColumnHeaderCell className="admin-website-actions-cell">操作</Table.ColumnHeaderCell>
                    </Table.Row>
                  </Table.Header>
                  <Table.Body>
                    {filtered.map((monitor) => (
                      <SortableWebsiteRow
                        key={monitor.id}
                        monitor={monitor}
                        selected={selectedWebsites.includes(monitor.id)}
                        dragDisabled={dragDisabled}
                        onSelect={toggleSelect}
                        onCheck={(target) =>
                          checkNow(target).catch((error: unknown) =>
                            toast.error(error instanceof Error ? error.message : '检测失败'),
                          )
                        }
                        onVisibility={(target, hidden) =>
                          setVisibility(target, hidden).catch((error: unknown) =>
                            toast.error(error instanceof Error ? error.message : '设置失败'),
                          )
                        }
                        onEnabled={(target, enabled) =>
                          setEnabled(target, enabled).catch((error: unknown) =>
                            toast.error(error instanceof Error ? error.message : '设置失败'),
                          )
                        }
                        onEdit={openEdit}
                        onRemove={setDeleteMonitor}
                      />
                    ))}
                  </Table.Body>
                </Table.Root>
              </div>
            )}
          </SortableContext>
        </DndContext>
        {filtered.length === 0 && (
          <Text align="center" color="gray" style={{ display: 'block', padding: 24 }}>
            {search ? '未找到匹配的网站' : '暂无网站监控'}
          </Text>
        )}
      </Card>

      <GlassDialog
        alert
        open={Boolean(deleteMonitor)}
        onOpenChange={(open) => {
          if (!open && !deleting) setDeleteMonitor(null);
        }}
      >
        <GlassDialogContent className="mn-dialog ">
          <GlassDialogTitle>确认删除</GlassDialogTitle>
          <div className="mn-form-scroll min-h-0 overflow-y-auto">
            <Text size="2">
              确定要删除网站监控 <strong>{deleteMonitor?.name}</strong> 吗？此操作不可撤销。
            </Text>
            <Flex gap="3" justify="end" mt="4">
              <Action onClick={() => setDeleteMonitor(null)} disabled={deleting} tone="normal">
                取消
              </Action>
              <Action
                onClick={() =>
                  deleteMonitor &&
                  remove(deleteMonitor).catch((error: unknown) =>
                    toast.error(error instanceof Error ? error.message : '删除失败'),
                  )
                }
                disabled={deleting}
                tone="danger"
              >
                {deleting ? '删除中...' : '确认删除'}
              </Action>
            </Flex>
          </div>
        </GlassDialogContent>
      </GlassDialog>

      <GlassDialog open={editOpen} onOpenChange={setEditOpen}>
        <GlassDialogContent className="mn-dialog !w-[min(43rem,calc(100%-2rem))]">
          <GlassDialogTitle>{editMonitor ? '编辑监控' : '添加监控'}</GlassDialogTitle>
          <div className="mn-form-scroll min-h-0 overflow-y-auto">
            <div className="admin-website-dialog-scroll">
              <Flex direction="column" gap="3">
                <Grid className="admin-website-compact-grid" columns={{ initial: '1', sm: '2' }} gap="3">
                  <div data-form-item="">
                    <Text size="2" weight="bold">
                      名称
                    </Text>
                    <FormInput
                      label="名称"
                      value={form.name}
                      size="lg"
                      onValueChange={(next) => update('name', next)}
                    />
                  </div>
                  <GlassSelect
                    label="检测方式"
                    className="!w-full min-w-0"
                    options={[
                      { value: 'GET', label: 'HTTP GET' },
                      { value: 'HEAD', label: 'HTTP HEAD' },
                      { value: 'TCP', label: 'TCP 端口' },
                    ]}
                    value={form.method}
                    onValueChange={(v) => {
                      if (v) updateMethod(v as WebsiteMethod);
                    }}
                  />
                </Grid>
                <div data-form-item="">
                  <Text size="2" weight="bold">
                    {form.method === 'TCP' ? '主机或 IP:端口' : '网址'}
                  </Text>
                  <FormInput
                    label="网址"
                    value={form.url}
                    placeholder={form.method === 'TCP' ? 'tcp://example.com:22' : 'https://example.com'}
                    onValueChange={(next) => update('url', next)}
                  />
                </div>
                <Grid className="admin-website-compact-grid" columns={{ initial: '1', sm: '3' }} gap="3">
                  <div data-form-item="">
                    <Text size="2" weight="bold">
                      检测间隔(秒)
                    </Text>
                    <FormInput
                      label="检测间隔(秒)"
                      type="number"
                      value={String(form.interval_sec)}
                      onValueChange={(next) => update('interval_sec', Number(next))}
                    />
                  </div>
                  <div data-form-item="">
                    <Text size="2" weight="bold">
                      超时(秒)
                    </Text>
                    <FormInput
                      label="超时(秒)"
                      type="number"
                      value={String(form.timeout_sec)}
                      onValueChange={(next) => update('timeout_sec', Number(next))}
                    />
                  </div>
                  <div data-form-item="">
                    <Text size="2" weight="bold">
                      宽限期(秒)
                    </Text>
                    <FormInput
                      label="宽限期(秒)"
                      type="number"
                      value={String(form.grace_period_sec)}
                      onValueChange={(next) => update('grace_period_sec', Number(next))}
                    />
                  </div>
                  {form.method !== 'TCP' && (
                    <>
                      <div data-form-item="">
                        <Text size="2" weight="bold">
                          最小状态码
                        </Text>
                        <FormInput
                          label="最小状态码"
                          type="number"
                          value={String(form.expected_status_min)}
                          onValueChange={(next) => update('expected_status_min', Number(next))}
                        />
                      </div>
                      <div data-form-item="">
                        <Text size="2" weight="bold">
                          最大状态码
                        </Text>
                        <FormInput
                          label="最大状态码"
                          type="number"
                          value={String(form.expected_status_max)}
                          onValueChange={(next) => update('expected_status_max', Number(next))}
                        />
                      </div>
                    </>
                  )}
                </Grid>
                <Flex gap="4" wrap="wrap">
                  <Switch label="启用检测" checked={form.enabled} onChange={(value) => update('enabled', value)} />
                  <Switch
                    checked={form.hide_url}
                    label="对游客隐藏地址"
                    onChange={(value) => update('hide_url', value)}
                  />
                  <Switch
                    label="对游客隐藏此监控"
                    checked={form.hidden}
                    onChange={(value) => update('hidden', value)}
                  />
                </Flex>
                <Grid className="admin-website-compact-grid" columns={{ initial: '1', sm: '3' }} gap="3">
                  <GlassSelect
                    label="探针来源"
                    className="!w-full min-w-0"
                    options={[
                      { value: 'off', label: '关闭' },
                      { value: 'selected', label: '指定节点' },
                      { value: 'country_auto', label: '按国家自动' },
                    ]}
                    value={form.agent_probe_mode}
                    onValueChange={(v) => {
                      if (v) update('agent_probe_mode', v as WebsiteAgentProbeMode);
                    }}
                  />
                  <div data-form-item="">
                    <Text size="2" weight="bold">
                      节点上限
                    </Text>
                    <FormInput
                      label="节点上限"
                      type="number"
                      min="1"
                      max="10"
                      value={String(form.agent_probe_limit)}
                      onValueChange={(next) => update('agent_probe_limit', Number(next))}
                    />
                  </div>
                  <Switch
                    label="探针参与主状态判定"
                    description={editMonitor?.probe_priority ? '关闭后改用服务器直检' : undefined}
                    disabled={form.agent_probe_mode === 'off'}
                    checked={form.agent_probe_status_enabled}
                    onChange={(v) => update('agent_probe_status_enabled', v)}
                  />
                </Grid>
                {form.agent_probe_mode === 'selected' && (
                  <Flex gap="2" wrap="wrap">
                    {clients.length > 0 ? (
                      clients.map((client) => (
                        <Checkbox
                          key={client.uuid}
                          label={client.name || client.uuid}
                          checked={form.agent_probe_clients.includes(client.uuid)}
                          onChange={(v) => toggleAgentProbeClient(client.uuid, v)}
                        />
                      ))
                    ) : (
                      <Text size="2" color="gray">
                        暂无可选节点
                      </Text>
                    )}
                  </Flex>
                )}
                {editMonitor?.status === 'down' && editMonitor.last_effective_reason && (
                  <Text size="2" color="orange" role="status">
                    {effectiveReasonLabel(editMonitor.last_effective_reason)}
                  </Text>
                )}
                {editMonitor?.probe_priority && (
                  <FallbackStatus site={monitors.find((m) => m.id === editMonitor.id) ?? editMonitor} />
                )}
                {editOpen && editMonitor && <SiteHistory key={editMonitor.id} id={editMonitor.id} checks={checks} />}
                <Flex gap="2" justify="end" wrap="wrap">
                  <Flex gap="2">
                    <Action onClick={() => setEditOpen(false)} tone="normal">
                      取消
                    </Action>
                    <Action onClick={save} disabled={saving} icon={<Save />} tone="primary">
                      {saving ? '保存中' : '保存'}
                    </Action>
                  </Flex>
                </Flex>
              </Flex>
            </div>
          </div>
        </GlassDialogContent>
      </GlassDialog>
    </Flex>
  );
}
