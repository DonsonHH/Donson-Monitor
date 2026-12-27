import { Choice, Action, FormInput } from '@/signal/Forms';
import { ArrowUpNarrowWide as SortAsc, ArrowDownWideNarrow as SortDesc } from 'lucide-react';
import { GlassButton, GlassButtonGroup, GlassButtonGroupItem, GlassTabs } from '@/components/liquid-glass';
import {
  GlassDialog,
  GlassDialogContent,
  GlassDialogTitle,
  GlassDialogDescription,
  GlassDialogFooter,
  GlassDialogClose,
} from '@/components/liquid-glass/glass-dialog';
import { Switch } from '@/components/liquid-glass/controls/Switch';
import { Checkbox } from '@/components/liquid-glass/controls/Checkbox';
import { FilterMenu } from '@/signal/Forms';
import { GlassInput } from '@/components/liquid-glass/glass-input';
import { Field, FieldLabel } from '@ui-sdk/react/field';
import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  DndContext,
  DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import {
  SortableContext,
  verticalListSortingStrategy,
  sortableKeyboardCoordinates,
  useSortable,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Flex, Text, Badge, Box, Separator, Tooltip } from '@radix-ui/themes';
import {
  Plus,
  Pencil,
  Trash2,
  Copy,
  Search,
  GripVertical,
  RefreshCw,
  Download,
  EyeOff,
  Server,
  Wifi,
  Layers,
  KeyRound,
} from 'lucide-react';
import { toast } from '@/components/liquid-glass/glass-toast';
import Loading from '../../components/Loading';
import { useApi } from '../../contexts/AuthContext';
import { useLiveData } from '../../contexts/LiveDataContext';
import Flag from '../../components/Flag';
import PriceTags from '../../components/PriceTags';
import { BillingCycleSelect, CurrencySymbols, ExpiryDateInput } from '../../components/admin/BillingControls';
import { TrafficLimitEditor } from '../../components/admin/TrafficLimitEditor';
import { formatBytes } from '../../utils/format';
import { isValidDisplayPrice, toDateInputValue } from '../../utils/billing';
import {
  createTrafficLimitFormValue,
  serializeTrafficLimitFormValue,
  TrafficLimitFormValue,
} from '../../utils/traffic';
import { ClientInfo, LiveDataMap } from '../../types';
import {
  AgentInstallOptions,
  AgentInstallPlatform,
  buildAgentInstallCommand,
  buildAgentUninstallAllCommand,
  defaultAgentInstallOptions,
  normalizeServerUrl,
} from '../../utils/agentInstallCommand';
import { AdminSortKey, getNodeGroups, NodeStatusFilter, sortAdminNodes } from '../../utils/monitorView';
import { fetchPublicSettings } from '../../utils/publicSettings';
import { notifyPublicDataUpdated, subscribePublicDataUpdated } from '../../utils/publicDataEvents';
import type { PublicDataUpdateDetail } from '../../utils/publicDataEvents';
import { moveAdminNodeInVisibleOrder } from '../../utils/adminNodeOrder';

interface AdminClient extends ClientInfo {
  token?: string;
  token_last_used_at?: string | null;
  token_last_used_ip?: string;
  token_rotated_at?: string | null;
  remark: string;
  public_remark: string;
  version: string;
  virtualization: string;
  kernel_version: string;
  cpu_name: string;
  gpu_name: string;
  created_at: string;
  updated_at: string;
  auto_renewal: boolean;
  traffic_limit_type: string;
  traffic_reset_day?: number;
}

type CommandClient = Partial<AdminClient> & Pick<AdminClient, 'uuid' | 'name'> & { token?: string };

function optimisticAdminClient(created: CommandClient): AdminClient {
  const now = new Date().toISOString();
  const { uuid, name, token, ...rest } = created;
  return {
    uuid,
    name,
    cpu_name: '',
    cpu_cores: 0,
    os: '',
    arch: '',
    region: '',
    mem_total: 0,
    swap_total: 0,
    disk_total: 0,
    group: '',
    tags: '',
    hidden: false,
    price: 0,
    billing_cycle: 0,
    currency: '$',
    expired_at: '',
    traffic_limit: 0,
    traffic_reset_day: 1,
    traffic_limit_type: 'max',
    sort_order: 0,
    token_last_used_at: null,
    token_last_used_ip: '',
    token_rotated_at: null,
    remark: '',
    public_remark: '',
    version: '',
    virtualization: '',
    kernel_version: '',
    gpu_name: '',
    created_at: now,
    updated_at: now,
    auto_renewal: false,
    ...rest,
  };
}

function applyAdminClientUpdate(current: AdminClient[], detail?: PublicDataUpdateDetail): AdminClient[] {
  const clientDelta = detail?.clients;
  if (!clientDelta) return current;
  const remove = new Set(clientDelta.remove || []);
  const upserts = (clientDelta.upsert || []).filter((client): client is Partial<AdminClient> & { uuid: string } =>
    Boolean(client && typeof client === 'object' && typeof (client as { uuid?: unknown }).uuid === 'string'),
  );
  const byUuid = new Map(current.filter((client) => !remove.has(client.uuid)).map((client) => [client.uuid, client]));
  for (const client of upserts) {
    const existing = byUuid.get(client.uuid);
    if (existing) byUuid.set(client.uuid, { ...existing, ...client });
    else
      byUuid.set(client.uuid, {
        ...optimisticAdminClient({ uuid: client.uuid, name: client.name || client.uuid }),
        ...client,
      });
  }
  return [...byUuid.values()];
}

interface SortableRowProps {
  node: AdminClient;
  selected: boolean;
  onSelect: (uuid: string) => void;
  isOnline: boolean | null;
  onDetail: (client: AdminClient) => void;
  onEdit: (client: AdminClient) => void;
  onDelete: (client: AdminClient) => void;
  onCmd: (client: CommandClient) => void;
  onRotateToken: (client: AdminClient) => void;
  dragDisabled?: boolean;
}

async function copyToClipboard(text: string, message = '已复制到剪贴板') {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(message);
  } catch {
    toast.error('复制失败，请手动复制');
  }
}

function CopyableIp({ value, muted }: { value: string; muted?: boolean }) {
  const family = value.includes(':') ? 'v6' : 'v4';
  return (
    <Flex align="center" gap="1" className={`admin-ip-line admin-ip-${family}`}>
      <Text
        size="1"
        color={muted ? 'gray' : undefined}
        title={value}
        className="admin-ip-value"
        style={{ fontFamily: 'monospace' }}
      >
        {value}
      </Text>
      <Action
        size="sm"
        className="w-8 !px-0"
        aria-label={'复制 IP ' + family}
        title="复制 IP"
        icon={<Copy />}
        onClick={() => copyToClipboard(value, 'IP 已复制')}
      />
    </Flex>
  );
}

function normalizeAgentVersion(version?: string) {
  const value = version?.trim();
  if (!value) return '';
  const semver = value.match(/v?\d+\.\d+\.\d+(?:[-+][\w.-]+)?/i)?.[0];
  if (semver) return /^v/i.test(semver) ? semver : `v${semver}`;
  if (/^v/i.test(value) || !/^\d/.test(value)) return value;
  return `v${value}`;
}

function compactOsLabel(os?: string) {
  const value = os?.trim();
  if (!value) return '';

  const lower = value.toLowerCase();
  const distroMap: Array<[RegExp, string]> = [
    [/debian/, 'debian'],
    [/ubuntu/, 'ubuntu'],
    [/centos/, 'centos'],
    [/rocky/, 'rocky'],
    [/alma/, 'alma'],
    [/fedora/, 'fedora'],
    [/alpine/, 'alpine'],
    [/openwrt/, 'openwrt'],
    [/open\s*suse|opensuse/, 'opensuse'],
    [/freebsd/, 'freebsd'],
    [/windows/, 'windows'],
    [/arch/, 'arch'],
  ];
  const distro = distroMap.find(([pattern]) => pattern.test(lower))?.[1] || lower.split(/\s+/)[0];
  const versionMatch = lower.match(/\b\d{1,3}(?:\.\d{1,2})?\b/);

  return `${distro}${versionMatch?.[0] || ''}`;
}

function formatSystemVersion(node: AdminClient) {
  const os = compactOsLabel(node.os) || node.os?.trim() || '';
  const arch = node.arch?.trim();
  return [os, arch].filter(Boolean).join(' / ') || '-';
}

function formatDetailTime(value?: string | null) {
  return value ? new Date(value).toLocaleString('zh-CN') : '-';
}

const SortableNodeCard = React.memo(function SortableNodeCard({
  node,
  selected,
  onSelect,
  isOnline,
  onDetail,
  onEdit,
  onDelete,
  onCmd,
  onRotateToken,
  dragDisabled,
}: SortableRowProps) {
  const agentVersion = normalizeAgentVersion(node.version) || '-';
  const systemVersion = formatSystemVersion(node);
  const fullVersionTitle = [
    `客户端版本: ${node.version || '-'}`,
    `系统版本: ${[node.os, node.arch].filter(Boolean).join(' / ') || '-'}`,
  ].join('\n');
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: node.uuid,
    disabled: dragDisabled,
  });

  const cardStyle = {
    opacity: isDragging ? 0.72 : 1,
    transform: CSS.Transform.toString(transform),
    transition,
    position: 'relative',
    zIndex: isDragging ? 2 : 0,
  } as React.CSSProperties;

  return (
    <article
      ref={setNodeRef}
      className={`mn-node admin-node-card${selected ? ' is-selected' : ''}${isDragging ? ' is-dragging' : ''}`}
      style={cardStyle}
    >
      <div className="mn-pick">
        <Tooltip content={dragDisabled ? '切到手动排序后可拖拽' : '拖拽排序'}>
          <button
            type="button"
            className="mn-grip"
            aria-label={`拖拽排序 ${node.name || node.uuid}`}
            disabled={dragDisabled}
            {...attributes}
            {...listeners}
          >
            <GripVertical size={16} />
          </button>
        </Tooltip>
        <div className="sig-select-item">
          <Checkbox
            size="sm"
            label={'选择 ' + (node.name || node.uuid)}
            checked={selected}
            onChange={() => onSelect(node.uuid)}
          />
        </div>
      </div>
      <button
        className="admin-node-card-title mn-node-identity"
        type="button"
        onClick={() => onDetail(node)}
        title={node.name || '查看详情'}
      >
        <Flag region={node.region} size={24} />
        <span>
          <strong>{node.name || '未命名'}</strong>
          <small>{[node.region, node.group].filter(Boolean).join(' · ') || '未分组'}</small>
        </span>
      </button>
      <div className="mn-node-presence">
        <span className={isOnline ? 'mn-up' : 'mn-idle'}>{isOnline == null ? '同步中' : isOnline ? '在线' : '离线'}</span>
        {Boolean(node.hidden) && (
          <span className="mn-private" title="对访客隐藏">
            <EyeOff size={13} />
            隐藏
          </span>
        )}
      </div>
      <div className="mn-node-address">
        {node.ipv4 && <CopyableIp value={node.ipv4} />}
        {node.ipv6 && <CopyableIp value={node.ipv6} muted />}
        {!node.ipv4 && !node.ipv6 && <span className="mn-none">—</span>}
      </div>
      <div className="mn-node-system" title={fullVersionTitle}>
        <span>{systemVersion}</span>
        <small>Agent {agentVersion}</small>
      </div>
      <div className="mn-node-cost">
        {node.price !== 0 || node.expired_at ? (
          <PriceTags
            price={node.price}
            billing_cycle={node.billing_cycle}
            expired_at={node.expired_at}
            currency={node.currency}
            showTags={false}
          />
        ) : (
          <span className="mn-none">—</span>
        )}
      </div>
      <div className="mn-node-commands">
        <GlassButtonGroup
          size="md"
          aria-label={'管理 ' + (node.name || node.uuid)}
          material="tinted"
          className="bg-blue-50 text-slate-800 dark:bg-slate-800 dark:text-slate-100"
        >
          <GlassButtonGroupItem aria-label="编辑" title="编辑" onClick={() => onEdit(node)}>
            <Pencil />
          </GlassButtonGroupItem>
          <GlassButtonGroupItem aria-label="安装命令" title="安装命令" onClick={() => onCmd(node)}>
            <Download />
          </GlassButtonGroupItem>
          <GlassButtonGroupItem aria-label="重置 Token" title="重置 Token" onClick={() => onRotateToken(node)}>
            <KeyRound />
          </GlassButtonGroupItem>
          <GlassButtonGroupItem
            aria-label="删除"
            title="删除"
            className="text-rose-600 dark:text-rose-300"
            onClick={() => onDelete(node)}
          >
            <Trash2 />
          </GlassButtonGroupItem>
        </GlassButtonGroup>
      </div>
    </article>
  );
});

function GenerateCommandDialog({
  client,
  open,
  onOpenChange,
}: {
  client: CommandClient;
  open: boolean;
  onOpenChange: (v: boolean) => void;
}) {
  const apiFetch = useApi();
  const [platform, setPlatform] = useState<AgentInstallPlatform>('unix');
  const [serverUrl, setServerUrl] = useState('');
  const [installOptions, setInstallOptions] = useState<AgentInstallOptions>(defaultAgentInstallOptions);
  const [agentToken, setAgentToken] = useState('');
  const [loadingToken, setLoadingToken] = useState(false);

  useEffect(() => {
    let cancelled = false;
    if (open) {
      setInstallOptions({ ...defaultAgentInstallOptions, trafficResetDay: String(client.traffic_reset_day ?? 1) });
      setAgentToken(client.token || '');
      fetchPublicSettings()
        .then((d) => {
          if (!cancelled) setServerUrl(d.script_domain || window.location.origin);
        })
        .catch(() => {
          if (!cancelled) setServerUrl(window.location.origin);
        });
    }
    return () => {
      cancelled = true;
    };
  }, [client.token, client.uuid, client.traffic_reset_day, open]);

  useEffect(() => {
    if (!open) return;
    if (client.token) {
      setLoadingToken(false);
      return;
    }
    let cancelled = false;
    setLoadingToken(true);
    (async () => {
      try {
        const result = await apiFetch('/admin/clients/' + client.uuid + '/token/install', { method: 'POST' });
        if (cancelled) return;
        if (typeof result.token === 'string' && result.token) {
          setAgentToken(result.token);
        } else {
          toast.error(result.error || '获取 Token 失败');
          onOpenChange(false);
        }
      } catch (error) {
        if (!cancelled) {
          toast.error(error instanceof Error ? error.message : '获取 Token 失败');
          onOpenChange(false);
        }
      } finally {
        if (!cancelled) setLoadingToken(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [apiFetch, client.token, client.uuid, onOpenChange, open]);

  const setOption = <K extends keyof AgentInstallOptions>(key: K, value: AgentInstallOptions[K]) => {
    setInstallOptions((prev) => ({ ...prev, [key]: value }));
  };

  const normalizedServerUrl = useMemo(() => {
    return normalizeServerUrl(serverUrl, window.location.origin);
  }, [serverUrl]);

  const cmd = buildAgentInstallCommand({
    platform,
    serverUrl: normalizedServerUrl,
    token: agentToken,
    options: installOptions,
    instanceId: client.uuid,
    nodeName: client.name,
  });
  const uninstallAllCmd = buildAgentUninstallAllCommand({
    platform,
    serverUrl: normalizedServerUrl,
    ghproxy: installOptions.ghproxy,
    scriptRef: installOptions.scriptRef,
  });

  return (
    <GlassDialog open={open} onOpenChange={onOpenChange}>
      <GlassDialogContent className="mn-dialog !w-[min(43rem,calc(100%-2rem))]">
        <GlassDialogTitle>安装探针</GlassDialogTitle>
        <GlassDialogDescription>{client.name}</GlassDialogDescription>
        <div className="mn-form-scroll min-h-0 overflow-y-auto">
          <GlassTabs
            aria-label="安装平台"
            value={platform}
            onValueChange={(v) => setPlatform(v as AgentInstallPlatform)}
            options={[
              { value: 'unix', label: 'Unix 自动检测' },
              { value: 'windows', label: 'Windows' },
            ]}
          />

          <Flex className="admin-command-options-scroll" direction="column" gap="3">
            <FieldInput
              label="连接地址"
              value={serverUrl}
              onChange={setServerUrl}
              placeholder={window.location.origin}
            />
            <Text size="2" weight="bold">
              安装选项
            </Text>
            <div className="install-options-grid">
              <div data-form-item="">
                <Text size="2" weight="bold" style={{ display: 'block', marginBottom: 4 }}>
                  安装模式
                </Text>
                <Choice
                  label="安装模式"
                  value={installOptions.installMode}
                  onValueChange={(v) => setOption('installMode', v as AgentInstallOptions['installMode'])}
                  options={[
                    { value: 'auto', label: '自动选择' },
                    { value: 'system', label: '系统服务' },
                    { value: 'user', label: '用户模式' },
                  ]}
                />
              </div>
              <FieldInput
                label="GitHub 代理"
                value={installOptions.ghproxy}
                onChange={(v) => setOption('ghproxy', v)}
                placeholder="为空则不使用代理"
              />
              <FieldInput
                label="下载代理"
                value={installOptions.downloadProxy}
                onChange={(v) => setOption('downloadProxy', v)}
                placeholder="例如 http://127.0.0.1:10808"
              />
              <FieldInput
                label="安装目录"
                value={installOptions.dir}
                onChange={(v) => setOption('dir', v)}
                placeholder={
                  platform === 'windows' ? 'C:\\Program Files\\CF VPS Monitor' : '自动选择系统目录或用户目录'
                }
              />
              <FieldInput
                label="服务名称"
                value={installOptions.serviceName}
                onChange={(v) => setOption('serviceName', v)}
                placeholder={platform === 'windows' ? 'CFVpsMonitorAgent' : 'cf-vps-monitor-agent'}
              />
              <FieldInput
                label="二进制下载地址"
                value={installOptions.binaryUrl || ''}
                onChange={(v) => setOption('binaryUrl', v)}
                placeholder="为空则自动下载预编译二进制"
              />
              <FieldInput
                label="SHA256SUMS 地址"
                value={installOptions.checksumUrl || ''}
                onChange={(v) => setOption('checksumUrl', v)}
                placeholder="自定义二进制地址必须填写"
              />
              <FieldInput
                label="Release Tag"
                value={installOptions.releaseTag || ''}
                onChange={(v) => setOption('releaseTag', v)}
                placeholder="为空则使用最新发布版"
              />
              <FieldInput
                label="磁盘包含"
                value={installOptions.mountInclude}
                onChange={(v) => setOption('mountInclude', v)}
                placeholder="例如 /,/data,/dev/sd*"
              />
              <FieldInput
                label="磁盘排除"
                value={installOptions.mountExclude}
                onChange={(v) => setOption('mountExclude', v)}
                placeholder="例如 /boot,tmpfs,/run"
              />
              <FieldInput
                label="网卡包含"
                value={installOptions.nicInclude}
                onChange={(v) => setOption('nicInclude', v)}
                placeholder="例如 eth*,ens*"
              />
              <FieldInput
                label="网卡排除"
                value={installOptions.nicExclude}
                onChange={(v) => setOption('nicExclude', v)}
                placeholder="例如 lo,docker*,veth*"
              />
              <div className="flex items-center gap-2 text-sm">
                <span>流量重置日</span><strong>每月 {client.traffic_reset_day ?? 1} 日</strong>
              </div>
            </div>
          </Flex>

          <Box className="admin-command-code">{loadingToken ? '正在获取 Token...' : cmd}</Box>
          <Flex justify="end" gap="2" mt="3">
            <Action
              onClick={() => copyToClipboard(uninstallAllCmd, '彻底卸载命令已复制')}
              icon={<Trash2 />}
              tone="danger"
            >
              彻底卸载
            </Action>
            <Action onClick={() => onOpenChange(false)} tone="normal">
              关闭
            </Action>
            <Action
              onClick={() => copyToClipboard(cmd, '命令已复制')}
              disabled={loadingToken || !agentToken}
              icon={<Copy />}
              tone="primary"
            >
              复制命令
            </Action>
          </Flex>
        </div>
      </GlassDialogContent>
    </GlassDialog>
  );
}

function DetailDialog({
  client,
  open,
  onOpenChange,
}: {
  client: AdminClient;
  open: boolean;
  onOpenChange: (v: boolean) => void;
}) {
  const fields: [string, string][] = [
    ['UUID', client.uuid],
    ['名称', client.name],
    ['IPv4', client.ipv4 || '-'],
    ['IPv6', client.ipv6 || '-'],
    ['操作系统', client.os || '-'],
    ['架构', client.arch || '-'],
    ['内核', client.kernel_version || '-'],
    ['虚拟化', client.virtualization || '-'],
    ['CPU', client.cpu_name || '-'],
    ['CPU核心', String(client.cpu_cores || '-')],
    ['GPU', client.gpu_name || '-'],
    ['总内存', formatBytes(client.mem_total)],
    ['总磁盘', formatBytes(client.disk_total)],
    ['总Swap', formatBytes(client.swap_total)],
    ['区域', client.region || '-'],
    ['分组', client.group || '-'],
    ['标签', client.tags || '-'],
    ['客户端版本', client.version || '-'],
    ['Token 最近使用', formatDetailTime(client.token_last_used_at)],
    ['Token 最近使用 IP', client.token_last_used_ip || '-'],
    ['Token 轮换时间', formatDetailTime(client.token_rotated_at)],
    ['创建时间', formatDetailTime(client.created_at)],
    ['更新时间', formatDetailTime(client.updated_at)],
  ];

  return (
    <GlassDialog open={open} onOpenChange={onOpenChange}>
      <GlassDialogContent className="mn-dialog !w-[min(34rem,calc(100%-2rem))]">
        <GlassDialogTitle>服务器详情</GlassDialogTitle>
        <GlassDialogDescription>{client.name}</GlassDialogDescription>
        <div className="mn-form-scroll min-h-0 overflow-y-auto">
          <Flex className="admin-node-detail-list" direction="column" gap="1">
            {fields.map(([label, value]) => (
              <div key={label} className="admin-node-detail-row">
                <Text className="admin-node-detail-label" size="2" color="gray">
                  {label}
                </Text>
                {label === 'IPv4' && client.ipv4 ? (
                  <CopyableIp value={client.ipv4} />
                ) : label === 'IPv6' && client.ipv6 ? (
                  <CopyableIp value={client.ipv6} muted />
                ) : (
                  <Text className="admin-node-detail-value" size="2">
                    {value}
                  </Text>
                )}
              </div>
            ))}
          </Flex>
          <Flex justify="end" mt="3">
            <Action onClick={() => onOpenChange(false)} tone="primary">
              完成
            </Action>
          </Flex>
        </div>
      </GlassDialogContent>
    </GlassDialog>
  );
}

function FieldInput({
  label,
  value,
  onChange,
  textarea,
  type,
  placeholder,
  helper,
  min,
  step,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  textarea?: boolean;
  type?: string;
  placeholder?: string;
  helper?: string;
  min?: string | number;
  step?: string | number;
}) {
  return (
    <div data-form-item="">
      <Text size="2" weight="bold" style={{ display: 'block', marginBottom: 4 }}>
        {label}
      </Text>
      {textarea ? (
        <textarea
          aria-label={label}
          style={{ width: '100%' }}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          rows={2}
          placeholder={placeholder}
        />
      ) : (
        <FormInput
          label={label}
          value={value}
          type={type === 'number' ? 'number' : 'text'}
          placeholder={placeholder}
          min={min as never}
          step={step as never}
          onValueChange={(next) => onChange(next)}
        />
      )}
      {helper && (
        <Text size="1" color="gray" style={{ display: 'block', marginTop: 4 }}>
          {helper}
        </Text>
      )}
    </div>
  );
}

function EditDialog({
  client,
  open,
  onOpenChange,
  onSaved,
}: {
  client: AdminClient | null;
  open: boolean;
  onOpenChange: (v: boolean) => void;
  onSaved: (uuid: string, patch: Partial<AdminClient>, saved?: Partial<AdminClient> & { uuid: string }) => void;
}) {
  const apiFetch = useApi();
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState<Record<string, unknown>>({});

  useEffect(() => {
    if (client)
      setForm({
        name: client.name || '',
        remark: client.remark || '',
        public_remark: client.public_remark || '',
        group: client.group || '',
        tags: client.tags || '',
        price: client.price ?? 0,
        currency: client.currency || '¥',
        billing_cycle: client.billing_cycle || 30,
        traffic_reset_day: client.traffic_reset_day ?? 1,
        traffic_limit_form: createTrafficLimitFormValue(client.traffic_limit, client.traffic_limit_type),
        expired_at: toDateInputValue(client.expired_at),
        hidden: client.hidden || false,
        auto_renewal: client.auto_renewal || false,
      });
  }, [client]);

  const update = (key: string, val: unknown) => setForm((prev) => ({ ...prev, [key]: val }));

  const handleSave = async () => {
    if (!client) return;
    setSaving(true);
    try {
      const payload = { ...form } as Record<string, unknown>;
      const price = Number(payload.price ?? 0);
      if (!isValidDisplayPrice(price)) {
        toast.error('价格无效：0 不显示，-1 表示免费');
        return;
      }
      payload.price = price;
      const billingCycle = parseInt(String(payload.billing_cycle || 30), 10);
      payload.billing_cycle = Number.isFinite(billingCycle) ? billingCycle : 30;
      payload.currency = String(payload.currency || '¥');
      const trafficLimit = serializeTrafficLimitFormValue(payload.traffic_limit_form as TrafficLimitFormValue);
      payload.traffic_limit = trafficLimit.traffic_limit;
      payload.traffic_limit_type = trafficLimit.traffic_limit_type;
      delete payload.traffic_limit_form;
      const resetDay = Number(payload.traffic_reset_day);
      if (!Number.isInteger(resetDay) || resetDay < 1 || resetDay > 31) {
        toast.error('流量重置日须为 1 到 31 的整数');
        return;
      }
      payload.traffic_reset_day = resetDay;
      if (payload.expired_at === '') payload.expired_at = null;
      const result = await apiFetch('/admin/clients/' + client.uuid + '/edit', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (result.success || result.uuid) {
        const saved =
          result.client && typeof result.client === 'object' && typeof result.client.uuid === 'string'
            ? (result.client as Partial<AdminClient> & { uuid: string })
            : undefined;
        toast.success('保存成功');
        onOpenChange(false);
        onSaved(client.uuid, payload as Partial<AdminClient>, saved);
      } else toast.error(result.error || '保存失败');
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <GlassDialog open={open} onOpenChange={onOpenChange}>
      <GlassDialogContent className="mn-dialog !w-[min(43rem,calc(100%-2rem))]">
        <GlassDialogTitle>编辑服务器</GlassDialogTitle>
        <div className="mn-form-scroll min-h-0 overflow-y-auto">
          <div className="mn-node-fields">
            <Flex className="mn-node-form" direction="column" gap="3">
              <FieldInput label="名称" value={String(form.name || '')} onChange={(v) => update('name', v)} />
              <FieldInput
                label="私有备注"
                value={String(form.remark || '')}
                onChange={(v) => update('remark', v)}
                textarea
              />
              <FieldInput
                label="公开备注"
                value={String(form.public_remark || '')}
                onChange={(v) => update('public_remark', v)}
                textarea
              />
              <FieldInput label="分组" value={String(form.group || '')} onChange={(v) => update('group', v)} />
              <FieldInput label="标签 (分号分隔)" value={String(form.tags || '')} onChange={(v) => update('tags', v)} />
              <Separator size="4" />
              <Text size="2" weight="bold">
                计费信息
              </Text>
              <div className="billing-price-grid">
                <Box>
                  <FieldInput
                    label="价格"
                    value={String(form.price ?? 0)}
                    onChange={(v) => update('price', v)}
                    type="number"
                    min="-1"
                    step="0.01"
                  />
                </Box>
                <Box>
                  <FieldInput
                    label="货币"
                    value={String(form.currency || '¥')}
                    onChange={(v) => update('currency', v)}
                  />
                </Box>
                <Text className="billing-price-helper" size="1" color="gray">
                  0 不显示，-1 表示免费
                </Text>
              </div>
              <CurrencySymbols value={String(form.currency ?? '¥')} onPick={(symbol) => update('currency', symbol)} />
              <div className="billing-schedule-grid">
                <Box>
                  <BillingCycleSelect
                    value={form.billing_cycle as number | string | undefined}
                    onChange={(v) => update('billing_cycle', v)}
                  />
                </Box>
                <Box>
                  <ExpiryDateInput value={String(form.expired_at || '')} onChange={(v) => update('expired_at', v)} />
                </Box>
              </div>
              <TrafficLimitEditor
                value={(form.traffic_limit_form as TrafficLimitFormValue) || createTrafficLimitFormValue(0, 'sum')}
                onChange={(value) => update('traffic_limit_form', value)}
              />
              <FieldInput label="每月流量重置日" value={String(form.traffic_reset_day ?? 1)}
                onChange={(v) => update('traffic_reset_day', v)} type="number" step={1} min={1}
                helper="1 至 31 日，当月没有该日时顺延到下月 1 日" />
              <Flex className="billing-switch-row" gap="3">
                <Flex className="billing-switch-item" align="center" justify="between">
                  <Switch
                    label="对游客隐藏"
                    labelSide="left"
                    checked={Boolean(form.hidden)}
                    onChange={(v) => update('hidden', v)}
                  />
                </Flex>
                <Flex className="billing-switch-item" align="center" justify="between">
                  <Switch
                    label="自动续费"
                    labelSide="left"
                    checked={Boolean(form.auto_renewal)}
                    onChange={(v) => update('auto_renewal', v)}
                  />
                </Flex>
              </Flex>
            </Flex>
          </div>
          <Flex gap="3" justify="end" mt="4">
            <Action onClick={() => onOpenChange(false)} tone="normal">
              取消
            </Action>
            <Action onClick={handleSave} disabled={saving} tone="primary">
              {saving ? '保存中...' : '保存'}
            </Action>
          </Flex>
        </div>
      </GlassDialogContent>
    </GlassDialog>
  );
}

function AddDialog({
  open,
  onOpenChange,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  onSaved: (created?: CommandClient) => void;
}) {
  const apiFetch = useApi();
  const [name, setName] = useState('');
  const [loading, setLoading] = useState(false);

  const handleAdd = async () => {
    setLoading(true);
    try {
      const result = await apiFetch('/admin/clients/add', { method: 'POST', body: JSON.stringify({ name }) });
      if (result.success || result.uuid) {
        toast.success('添加成功');
        const apiClient =
          result.client && typeof result.client === 'object' && typeof result.client.uuid === 'string'
            ? (result.client as Partial<AdminClient> & { uuid: string; name?: string })
            : null;
        const created = apiClient
          ? {
              ...apiClient,
              name: apiClient.name || name.trim() || '未命名服务器',
              token: typeof result.token === 'string' ? result.token : undefined,
            }
          : typeof result.uuid === 'string'
            ? {
                uuid: result.uuid,
                name: name.trim() || '未命名服务器',
                token: typeof result.token === 'string' ? result.token : undefined,
              }
            : undefined;
        setName('');
        onOpenChange(false);
        onSaved(created);
      } else toast.error(result.error || '添加失败');
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : '添加失败');
    } finally {
      setLoading(false);
    }
  };

  return (
    <GlassDialog open={open} onOpenChange={onOpenChange}>
      <GlassDialogContent className="mn-dialog ">
        <GlassDialogTitle>添加服务器</GlassDialogTitle>
        <div className="mn-form-scroll min-h-0 overflow-y-auto">
          <Flex direction="column" gap="3" mt="2">
            <FieldInput label="服务器名称" value={name} onChange={setName} placeholder="可选，创建后可修改" />
            <Text size="1" color="gray">
              创建后将生成 Token，用于 Agent 连接
            </Text>
          </Flex>
          <Flex gap="3" justify="end" mt="4">
            <Action onClick={() => onOpenChange(false)} tone="normal">
              取消
            </Action>
            <Action onClick={handleAdd} disabled={loading} tone="primary">
              {loading ? '创建中...' : '创建'}
            </Action>
          </Flex>
        </div>
      </GlassDialogContent>
    </GlassDialog>
  );
}

function DeleteDialog({
  client,
  open,
  onOpenChange,
  onDeleted,
}: {
  client: AdminClient | null;
  open: boolean;
  onOpenChange: (v: boolean) => void;
  onDeleted: (uuid: string) => void;
}) {
  const apiFetch = useApi();
  const [deleting, setDeleting] = useState(false);

  const handleDelete = async () => {
    if (!client) return;
    setDeleting(true);
    try {
      const result = await apiFetch('/admin/clients/' + client.uuid + '/remove', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      if (result.success) {
        toast.success('已删除 ' + client.name);
        onOpenChange(false);
        onDeleted(client.uuid);
      } else throw Error(result.error || '删除失败');
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : '删除失败');
      throw e;
    } finally {
      setDeleting(false);
    }
  };

  return (
    <GlassDialog
      alert
      open={open}
      onOpenChange={(v) => {
        if (!deleting) onOpenChange(v);
      }}
    >
      <GlassDialogContent>
        <GlassDialogTitle>删除服务器“{client?.name}”？</GlassDialogTitle>
        <GlassDialogDescription>删除后无法恢复此节点及其监控记录。</GlassDialogDescription>
        <GlassDialogFooter>
          <GlassDialogClose disabled={deleting}>取消</GlassDialogClose>
          <GlassDialogClose variant="solid" disabled={deleting || !client} action={handleDelete}>
            {deleting ? '正在删除' : '确认删除'}
          </GlassDialogClose>
        </GlassDialogFooter>
      </GlassDialogContent>
    </GlassDialog>
  );
}

function RotateTokenDialog({
  client,
  open,
  onOpenChange,
  onRotated,
}: {
  client: AdminClient | null;
  open: boolean;
  onOpenChange: (v: boolean) => void;
  onRotated: (token?: string) => void;
}) {
  const apiFetch = useApi();
  const [rotating, setRotating] = useState(false);

  const handleRotate = async () => {
    if (!client) return;
    setRotating(true);
    try {
      const result = await apiFetch('/admin/clients/' + client.uuid + '/token/rotate', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      if (result.success) {
        toast.success('Token 已重置，请重新复制安装命令');
        onOpenChange(false);
        onRotated(typeof result.token === 'string' ? result.token : undefined);
      } else {
        toast.error(result.error || '重置 Token 失败');
      }
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : '重置 Token 失败');
    } finally {
      setRotating(false);
    }
  };

  return (
    <GlassDialog alert open={open} onOpenChange={onOpenChange}>
      <GlassDialogContent className="mn-dialog ">
        <GlassDialogTitle>重置 Agent Token</GlassDialogTitle>
        <div className="mn-form-scroll min-h-0 overflow-y-auto">
          <Flex direction="column" gap="2">
            <Text size="2">
              确定要重置 <strong>{client?.name}</strong> 的 Agent Token 吗？
            </Text>
            <Text size="2" color="gray">
              旧 Agent 会立刻无法继续上报，需要用新的安装命令或配置重新启动。
            </Text>
          </Flex>
          <Flex gap="3" justify="end" mt="4">
            <Action onClick={() => onOpenChange(false)} tone="normal">
              取消
            </Action>
            <Action onClick={handleRotate} disabled={rotating} tone="danger">
              {rotating ? '重置中...' : '确认重置'}
            </Action>
          </Flex>
        </div>
      </GlassDialogContent>
    </GlassDialog>
  );
}

export default function AdminDashboard() {
  const apiFetch = useApi();
  const { liveData: rawLiveData, refresh: refreshLive, snapshotReady } = useLiveData();
  const [clients, setClients] = useState<AdminClient[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [selectedGroup, setSelectedGroup] = useState('all');
  const [statusFilter, setStatusFilter] = useState<NodeStatusFilter>('all');
  const [sortKey, setSortKey] = useState<AdminSortKey>('manual');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const [addOpen, setAddOpen] = useState(false);
  const [editClient, setEditClient] = useState<AdminClient | null>(null);
  const [editOpen, setEditOpen] = useState(false);
  const [deleteClient, setDeleteClient] = useState<AdminClient | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [rotateTokenClient, setRotateTokenClient] = useState<AdminClient | null>(null);
  const [rotateTokenOpen, setRotateTokenOpen] = useState(false);
  const [detailClient, setDetailClient] = useState<AdminClient | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [cmdClient, setCmdClient] = useState<CommandClient | null>(null);
  const [cmdOpen, setCmdOpen] = useState(false);

  // This screen displays membership, never individual CPU samples. Keep equal sets referentially stable.
  const membership = JSON.stringify([...(rawLiveData?.online ?? [])].sort());
  const liveData: LiveDataMap = useMemo(() => ({ online: JSON.parse(membership) as string[], data: {} }), [membership]);
  const onlineSet = useMemo(() => new Set(liveData.online), [liveData]);
  const openDetail = useCallback((c: AdminClient) => {
    setDetailClient(c);
    setDetailOpen(true);
  }, []);
  const openEdit = useCallback((c: AdminClient) => {
    setEditClient(c);
    setEditOpen(true);
  }, []);
  const openDelete = useCallback((c: AdminClient) => {
    setDeleteClient(c);
    setDeleteOpen(true);
  }, []);
  const openCommand = useCallback((c: CommandClient) => {
    setCmdClient(c);
    setCmdOpen(true);
  }, []);
  const changeCommand = useCallback((v: boolean) => {
    setCmdOpen(v);
    if (!v) setCmdClient(null);
  }, []);
  const openRotation = useCallback((c: AdminClient) => {
    setRotateTokenClient(c);
    setRotateTokenOpen(true);
  }, []);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  // 批量选择
  const [selectedNodes, setSelectedNodes] = useState<string[]>([]);
  const [batchDeleteOpen, setBatchDeleteOpen] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);

  const toggleSelect = useCallback((uuid: string) => {
    setSelectedNodes((prev) => (prev.includes(uuid) ? prev.filter((id) => id !== uuid) : [...prev, uuid]));
  }, []);

  const toggleSelectAll = () => {
    const filteredUuids = filtered.map((c) => c.uuid);
    const filteredSet = new Set(filteredUuids);
    setSelectedNodes((prev) => {
      const allVisibleSelected = filteredUuids.length > 0 && filteredUuids.every((uuid) => prev.includes(uuid));
      if (allVisibleSelected) return prev.filter((uuid) => !filteredSet.has(uuid));
      return Array.from(new Set([...prev, ...filteredUuids]));
    });
  };

  const batchHideNodes = async () => {
    try {
      const result = await apiFetch('/admin/clients/batch-hide', {
        method: 'POST',
        body: JSON.stringify({ uuids: selectedNodes }),
      });
      if (!result.success) throw new Error(result.error || '批量隐藏失败');
      toast.success(`已隐藏 ${result.updated ?? selectedNodes.length} 个节点`);
      setClients((prev) =>
        prev.map((client) => (selectedNodes.includes(client.uuid) ? { ...client, hidden: true } : client)),
      );
      setSelectedNodes([]);
      notifyPublicDataUpdated({
        clients: {
          upsert: clients
            .filter((client) => selectedNodes.includes(client.uuid))
            .map((client) => ({ ...client, hidden: true })),
          remove: selectedNodes,
        },
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '批量隐藏失败');
    }
  };

  const batchDeleteNodes = async () => {
    if (batchBusy || !selectedNodes.length) return;
    setBatchBusy(true);
    try {
      const result = await apiFetch('/admin/clients/batch-remove', {
        method: 'POST',
        body: JSON.stringify({ uuids: selectedNodes }),
      });
      if (!result.success) throw new Error(result.error || '批量删除失败');
      toast.success(`已删除 ${result.removed ?? selectedNodes.length} 个节点`);
      setClients((prev) => prev.filter((client) => !selectedNodes.includes(client.uuid)));
      setSelectedNodes([]);
      setBatchDeleteOpen(false);
      notifyPublicDataUpdated({ clients: { remove: selectedNodes } });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '批量删除失败');
      throw error;
    } finally {
      setBatchBusy(false);
    }
  };

  const sortedClients = useMemo(() => {
    if (!snapshotReady && statusFilter !== 'all') return [];
    return sortAdminNodes(clients, liveData, {
      searchTerm: search,
      selectedGroup,
      statusFilter,
      sortKey,
      sortDir,
    }) as AdminClient[];
  }, [clients, liveData, search, selectedGroup, statusFilter, sortKey, sortDir, snapshotReady]);

  const filtered = useMemo(() => sortedClients, [sortedClients]);
  const filteredUuids = useMemo(() => filtered.map((client) => client.uuid), [filtered]);
  const dragDisabled =
    sortKey !== 'manual' || Boolean(search.trim()) || selectedGroup !== 'all' || statusFilter !== 'all';

  const loadEpoch = React.useRef(0);
  const [listError, setListError] = useState(false);
  const loadClients = useCallback(
    async (force = false) => {
      const epoch = ++loadEpoch.current;
      try {
        const data = await apiFetch(force ? '/admin/clients?refresh=1' : '/admin/clients');
        if (epoch !== loadEpoch.current) return;
        if (!Array.isArray(data)) throw Error('invalid node list');
        setClients(data);
        setListError(false);
        const present = new Set(data.map((node) => node.uuid));
        setSelectedNodes((items) => items.filter((id) => present.has(id)));
      } catch {
        if (epoch === loadEpoch.current) setListError(true);
      }
      if (epoch === loadEpoch.current) setLoading(false);
    },
    [apiFetch],
  );

  useEffect(() => {
    loadClients();
  }, [loadClients]);
  useEffect(() => {
    let last = 0;
    const handleVisible = () => {
      if (document.hidden || Date.now() - last < 800) return;
      last = Date.now();
      void loadClients();
    };
    document.addEventListener('visibilitychange', handleVisible);
    window.addEventListener('focus', handleVisible);
    const unsubscribePublicData = subscribePublicDataUpdated((detail) => {
      if (detail?.clients) {
        loadEpoch.current++;
        setLoading(false);
        setClients((current) => applyAdminClientUpdate(current, detail));
        return;
      }
      void loadClients(true);
    });
    const iv = window.setInterval(() => {
      if (!document.hidden) void loadClients();
    }, 60_000);
    return () => {
      document.removeEventListener('visibilitychange', handleVisible);
      window.removeEventListener('focus', handleVisible);
      unsubscribePublicData();
      window.clearInterval(iv);
    };
  }, [loadClients]);

  const groups = useMemo(() => getNodeGroups(clients), [clients]);

  const handleDragEnd = async (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id || dragDisabled) return;

    const previousClients = clients;
    const nextClients = moveAdminNodeInVisibleOrder(clients, filtered, String(active.id), String(over.id));
    if (nextClients === clients) return;
    setClients(nextClients);

    try {
      const result = await apiFetch('/admin/clients/reorder', {
        method: 'POST',
        body: JSON.stringify({ uuids: nextClients.map((client) => client.uuid) }),
      });
      if (result.success) {
        toast.success('节点排序已更新');
        notifyPublicDataUpdated({ clients: { upsert: nextClients } });
      } else {
        toast.error(result.error || '排序失败');
        setClients(previousClients);
        loadClients(true);
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '排序失败');
      setClients(previousClients);
      loadClients(true);
    }
  };

  const selectedVisibleCount = useMemo(() => {
    const visible = new Set(filtered.map((client) => client.uuid));
    return selectedNodes.filter((uuid) => visible.has(uuid)).length;
  }, [filtered, selectedNodes]);

  const allFilteredSelected = filtered.length > 0 && selectedVisibleCount === filtered.length;
  const onlineCount = clients.filter((c) => onlineSet.has(c.uuid)).length;
  const hiddenCount = clients.filter((c) => c.hidden).length;

  if (loading) return <Loading />;

  return (
    <Flex className="admin-dashboard-page mn-dashboard" direction="column" gap="3">
      {listError && (
        <div className="mn-retry" role="alert">
          无法刷新服务器列表<Action onClick={() => void loadClients(true)}>重新加载</Action>
        </div>
      )}
      <header className="mn-page-head">
        <div className="mn-heading">
          <h1>服务器</h1>
          <span>{clients.length}</span>
        </div>
        <div className="mn-kpis">
          <span>
            <Wifi />
            在线 <b>{snapshotReady ? onlineCount : '—'}</b>
          </span>
          <span>
            <Server />
            离线 <b>{snapshotReady ? clients.length - onlineCount : '—'}</b>
          </span>
          <span>
            <Layers />
            分组 <b>{groups.length}</b>
          </span>
          <span>
            <EyeOff />
            隐藏 <b>{hiddenCount}</b>
          </span>
        </div>
        <Action tone="primary" onClick={() => setAddOpen(true)} icon={<Plus />}>
          添加服务器
        </Action>
      </header>

      <section className="sig-admin-filter">
        <div className="sig-admin-toolbar">
          <div className="sig-admin-primary sig-node-tools">
            <Box className="sig-admin-status" inert={!snapshotReady} aria-busy={!snapshotReady}>
              <GlassTabs
                size="lg"
                aria-label="在线状态"
                value={statusFilter}
                onValueChange={(v) => setStatusFilter(v as NodeStatusFilter)}
                options={[
                  { value: 'all', label: '全部' },
                  { value: 'online', label: '在线' },
                  { value: 'offline', label: '离线' },
                ]}
              />
            </Box>

            <Flex className="sig-admin-query" gap="2" align="center">
              <Field className="min-w-0 flex-1">
                <FieldLabel className="sr-only">查找服务器</FieldLabel>
                <GlassInput
                  size="lg"
                  material="tinted"
                  className="w-full bg-slate-100 text-slate-900 dark:bg-slate-800 dark:text-slate-100"
                  placeholder="查找服务器"
                  value={search}
                  onValueChange={setSearch}
                  start={<Search />}
                  clearLabel="清空搜索"
                />
              </Field>
              <GlassButton
                size="lg"
                aria-label="刷新"
                icon={<RefreshCw />}
                material="tinted"
                className="w-12 !px-0 bg-slate-100 text-slate-900 dark:bg-slate-800 dark:text-slate-100"
                onClick={() => {
                  refreshLive();
                  return loadClients(true);
                }}
              />
            </Flex>

            {selectedNodes.length > 0 && (
              <Flex className="admin-selection-inline" gap="2" align="center">
                <Badge variant="soft" color="blue">
                  已选 {selectedNodes.length}
                </Badge>
                {selectedVisibleCount !== selectedNodes.length && (
                  <Text size="1" color="gray">
                    当前结果 {selectedVisibleCount}
                  </Text>
                )}
                <Action onClick={() => setBatchDeleteOpen(true)} icon={<Trash2 />} tone="danger">
                  删除
                </Action>
                <Action onClick={batchHideNodes} icon={<EyeOff />} tone="normal">
                  隐藏
                </Action>
                <Action onClick={() => setSelectedNodes([])} tone="normal">
                  清除
                </Action>
              </Flex>
            )}

            <FilterMenu
              label="分组筛选"
              value={selectedGroup}
              onValueChange={(v) => setSelectedGroup(v || 'all')}
              options={[{ value: 'all', label: '全部分组' }, ...groups.map((value) => ({ value, label: value }))]}
            />

            <Flex className="sig-admin-sort" gap="2" align="center">
              <GlassTabs
                size="lg"
                aria-label="排序依据"
                value={sortKey}
                onValueChange={(v) => setSortKey(v as AdminSortKey)}
                options={[
                  { value: 'manual', label: '手动' },
                  { value: 'name', label: '名称' },
                  { value: 'status', label: '状态' },
                ]}
              />
              <GlassButton
                size="lg"
                material="tinted"
                className="w-12 !px-0 bg-slate-100 text-slate-900 dark:bg-slate-800 dark:text-slate-100"
                disabled={sortKey === 'manual'}
                aria-label={sortDir === 'asc' ? '切换为降序' : '切换为升序'}
                icon={sortDir === 'asc' ? <SortAsc /> : <SortDesc />}
                onClick={() => setSortDir((v) => (v === 'asc' ? 'desc' : 'asc'))}
              />
            </Flex>
          </div>
        </div>
      </section>

      <section className="mn-nodes">
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
          <SortableContext items={filteredUuids} strategy={verticalListSortingStrategy}>
            <div className="mn-node-head">
              <div className="sig-select-item">
                <Checkbox size="sm" label="全选" checked={allFilteredSelected} onChange={toggleSelectAll} />
              </div>
              <span>节点 · {filtered.length}</span>
              <span>状态</span>
              <span>IP 地址</span>
              <span>系统与探针</span>
              <span>计费与到期</span>
              <span>操作</span>
            </div>
            {filtered.length === 0 ? (
              <Text align="center" color="gray" style={{ display: 'block', padding: 24 }}>
                {search ? '未找到匹配的服务器' : '暂无服务器'}
              </Text>
            ) : (
              <div className="mn-node-list">
                {filtered.map((client) => (
                  <SortableNodeCard
                    key={client.uuid}
                    node={client}
                    selected={selectedNodes.includes(client.uuid)}
                    onSelect={toggleSelect}
                    isOnline={snapshotReady ? onlineSet.has(client.uuid) : null}
                    dragDisabled={dragDisabled}
                    onDetail={openDetail}
                    onEdit={openEdit}
                    onDelete={openDelete}
                    onCmd={openCommand}
                    onRotateToken={openRotation}
                  />
                ))}
              </div>
            )}
          </SortableContext>
        </DndContext>
      </section>
      {batchDeleteOpen && (
        <BatchDeleteDialog
          count={selectedNodes.length}
          open={batchDeleteOpen}
          onOpenChange={setBatchDeleteOpen}
          busy={batchBusy}
          onConfirm={batchDeleteNodes}
        />
      )}
      {addOpen && (
        <AddDialog
          open={addOpen}
          onOpenChange={setAddOpen}
          onSaved={(created) => {
            if (created) {
              const optimistic = optimisticAdminClient(created);
              setClients((prev) =>
                prev.some((client) => client.uuid === created.uuid) ? prev : [...prev, optimistic],
              );
              notifyPublicDataUpdated({ clients: { upsert: [optimistic] } });
            } else {
              notifyPublicDataUpdated();
            }
            if (created?.token) {
              setCmdClient(created);
              setCmdOpen(true);
            }
          }}
        />
      )}
      {editOpen && (
        <EditDialog
          client={editClient}
          open={editOpen}
          onOpenChange={setEditOpen}
          onSaved={(uuid, patch, saved) => {
            const updated = saved || { ...(editClient || { uuid }), ...patch, uuid };
            setClients((prev) => prev.map((client) => (client.uuid === uuid ? { ...client, ...updated } : client)));
            notifyPublicDataUpdated({
              clients: {
                upsert: [updated],
                remove: updated.hidden ? [uuid] : undefined,
              },
            });
          }}
        />
      )}
      {rotateTokenOpen && (
        <RotateTokenDialog
          client={rotateTokenClient}
          open={rotateTokenOpen}
          onOpenChange={setRotateTokenOpen}
          onRotated={(token) => {
            void loadClients(true);
            if (rotateTokenClient && token) {
              setCmdClient({ uuid: rotateTokenClient.uuid, name: rotateTokenClient.name, token });
              setCmdOpen(true);
            }
          }}
        />
      )}
      {deleteOpen && (
        <DeleteDialog
          client={deleteClient}
          open={deleteOpen}
          onOpenChange={setDeleteOpen}
          onDeleted={(uuid) => {
            setClients((prev) => prev.filter((client) => client.uuid !== uuid));
            notifyPublicDataUpdated({ clients: { remove: [uuid] } });
          }}
        />
      )}
      {detailClient && <DetailDialog client={detailClient} open={detailOpen} onOpenChange={setDetailOpen} />}
      {cmdClient && <GenerateCommandDialog client={cmdClient} open={cmdOpen} onOpenChange={changeCommand} />}
    </Flex>
  );
}

function BatchDeleteDialog({
  count,
  open,
  busy,
  onOpenChange,
  onConfirm,
}: {
  count: number;
  open: boolean;
  busy: boolean;
  onOpenChange: (v: boolean) => void;
  onConfirm: () => Promise<void>;
}) {
  return (
    <GlassDialog
      alert
      open={open}
      onOpenChange={(v) => {
        if (!busy) onOpenChange(v);
      }}
    >
      <GlassDialogContent>
        <GlassDialogTitle>删除选中的 {count} 台服务器？</GlassDialogTitle>
        <GlassDialogDescription>节点和历史记录都将永久删除。</GlassDialogDescription>
        <GlassDialogFooter>
          <GlassDialogClose disabled={busy}>取消</GlassDialogClose>
          <GlassDialogClose variant="solid" action={onConfirm} disabled={busy || !count}>
            确认删除
          </GlassDialogClose>
        </GlassDialogFooter>
      </GlassDialogContent>
    </GlassDialog>
  );
}
