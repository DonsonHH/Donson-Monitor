import { summarizeSelectionValue } from '../../utils/batchPrefill';
import { Action, FormInput, Choice } from '@/signal/Forms';
import { GlassTabs } from '@/components/liquid-glass';
import { Checkbox } from '@/components/liquid-glass/controls/Checkbox';
import { Switch } from '@/components/liquid-glass/controls/Switch';
import {
  GlassDialog,
  GlassDialogContent,
  GlassDialogTitle,
  GlassDialogDescription,
  GlassDialogFooter,
  GlassDialogClose,
} from '@/components/liquid-glass/glass-dialog';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Flex, Text, Badge, Table, Box } from '@radix-ui/themes';
import { Plus, Pencil, Trash2, Search, Send, Save, TrendingUp, Bell } from 'lucide-react';
import { useNavigate, useParams } from 'react-router-dom';
import { toast } from '@/components/liquid-glass/glass-toast';
import Loading from '../../components/Loading';
import { useApi } from '../../contexts/AuthContext';
import { SettingCard, SettingInput, SettingTextarea } from '../../components/admin/SettingCard';
import { getChangedSettings, type SettingsMap } from '../../utils/settingsDiff';

const credentialFields = {
  email_smtp_username: 'SMTP 用户名', email_smtp_password: 'SMTP 密码',
  telegram_bot_token: 'Bot Token', telegram_chat_id: 'Chat ID',
  webhook_url: 'Webhook 地址', webhook_secret: '签名密钥',
  webhook_password: 'Basic Auth 密码', webhook_headers_json: 'Headers',
} as const;
type Credential = keyof typeof credentialFields;
const credentialKeys = Object.keys(credentialFields) as Credential[];
const credentialPrefix = (key: Credential) => key.replace(/_json$/, '');

const notificationTabValues = ['settings', 'offline', 'expiry', 'load'] as const;
type NotificationTab = (typeof notificationTabValues)[number];
type NotificationClient = {
  uuid: string;
  name?: string;
  ipv4?: string;
  ipv6?: string;
  region?: string;
  expired_at?: string;
};
type OfflineNotification = {
  client: string;
  enable?: boolean;
  grace_period?: number;
  last_notified?: string | null;
};
type ExpiryNotification = {
  client: string;
  enable?: boolean;
  advance_days?: number;
  last_notified?: string | null;
};
type LoadNotification = {
  id: number;
  name?: string;
  metric?: string;
  threshold?: number;
  ratio?: number;
  interval_min?: number;
  clients?: string[];
  all_clients?: boolean;
};
type LoadNotificationForm = Partial<LoadNotification> & {
  clients?: string[];
  all_clients?: boolean;
};
const emptyTabState: Record<NotificationTab, boolean> = {
  settings: false,
  offline: false,
  expiry: false,
  load: false,
};

function toNotificationTab(value?: string): NotificationTab {
  return notificationTabValues.includes(value as NotificationTab) ? (value as NotificationTab) : 'settings';
}

function NotificationTableHeader({ label, unit }: { label: string; unit?: string }) {
  return (
    <span className="notification-table-header">
      <span className="notification-table-header-label">{label}</span>
      {unit && <span className="notification-table-header-unit">{unit}</span>}
    </span>
  );
}

function clientDisplayIp(client: NotificationClient) {
  return client.ipv4 || client.ipv6 || '';
}

const DEFAULT_GRACE_PERIOD_SEC = 360;
export default function AdminNotifications() {
  const apiFetch = useApi();
  const navigate = useNavigate();
  const { tab: urlTab } = useParams<{ tab?: string }>();
  const initialTab = toNotificationTab(urlTab);
  const [activeTab, setActiveTab] = useState<NotificationTab>(initialTab);
  const [tabLoading, setTabLoading] = useState<Record<NotificationTab, boolean>>({
    ...emptyTabState,
    [initialTab]: true,
  });
  const [loadedTabs, setLoadedTabs] = useState<Record<NotificationTab, boolean>>(emptyTabState);
  const [offlineNotifications, setOfflineNotifications] = useState<OfflineNotification[]>([]);
  const [expiryNotifications, setExpiryNotifications] = useState<ExpiryNotification[]>([]);
  const [clients, setClients] = useState<NotificationClient[]>([]);
  const [loadNotifications, setLoadNotifications] = useState<LoadNotification[]>([]);
  const [settings, setSettings] = useState<SettingsMap>({});
  const [originalSettings, setOriginalSettings] = useState<SettingsMap>({});
  const [settingsSaving, setSettingsSaving] = useState(false);
  const [testingTelegram, setTestingTelegram] = useState(false);
  const [testRecipient, setTestRecipient] = useState('');
  const [testEmailSending, setTestEmailSending] = useState(false);
  const [testWebhookSending, setTestWebhookSending] = useState(false);
  const [smtpOpen, setSmtpOpen] = useState(false);
  const [telegramOpen, setTelegramOpen] = useState(false);
  const [webhookOpen, setWebhookOpen] = useState(false);
  const clientsRef = useRef<NotificationClient[]>([]);
  const clientsLoadedRef = useRef(false);
  const clientsLoadPromiseRef = useRef<Promise<NotificationClient[]> | null>(null);

  const syncChannelCards = useCallback((method: string) => {
    setSmtpOpen(method === 'email');
    setTelegramOpen(method === 'telegram');
    setWebhookOpen(method === 'webhook');
  }, []);

  // Offline tab state
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedClients, setSelectedClients] = useState<string[]>([]);
  const [batchDialogOpen, setBatchDialogOpen] = useState(false);
  const [mixedValues,setMixedValues]=useState(false);
  const [batchForm, setBatchForm] = useState({ enable: true, grace_period: DEFAULT_GRACE_PERIOD_SEC });
  const [editDialogOpen, setEditDialogOpen] = useState(false);
  const [editingOffline, setEditingOffline] = useState<string | null>(null);
  const [editForm, setEditForm] = useState({ enable: false, grace_period: DEFAULT_GRACE_PERIOD_SEC });
  const [expiryBatchDialogOpen, setExpiryBatchDialogOpen] = useState(false);
  const [expiryBatchForm, setExpiryBatchForm] = useState({ enable: true, advance_days: 7 });
  const [expiryEditDialogOpen, setExpiryEditDialogOpen] = useState(false);
  const [editingExpiry, setEditingExpiry] = useState<string | null>(null);
  const [expiryEditForm, setExpiryEditForm] = useState({ enable: false, advance_days: 7 });

  // Load tab state
  const [deletingRule, setDeletingRule] = useState<LoadNotification | null>(null);
  const [mutating, setMutating] = useState(false);
  const lock = useRef(false);
  const mutate = async (work: () => Promise<void>) => {
    if (lock.current) return;
    lock.current = true;
    setMutating(true);
    try {
      await work();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '更新失败，请重试');
    } finally {
      lock.current = false;
      setMutating(false);
    }
  };
  const [loadDialogOpen, setLoadDialogOpen] = useState(false);
  const [editingLoad, setEditingLoad] = useState<LoadNotification | null>(null);
  const [loadForm, setLoadForm] = useState<LoadNotificationForm>({});

  useEffect(() => {
    setActiveTab(toNotificationTab(urlTab));
    setSelectedClients([]);
  }, [urlTab]);

  const handleTabChange = (value: string) => {
    const nextTab = toNotificationTab(value);
    setActiveTab(nextTab);
    setSelectedClients([]);
    navigate(`/admin/notifications/${nextTab}`);
  };

  const setTabBusy = useCallback((tab: NotificationTab, busy: boolean) => {
    setTabLoading((prev) => ({ ...prev, [tab]: busy }));
  }, []);

  const markTabLoaded = useCallback((tab: NotificationTab) => {
    setLoadedTabs((prev) => ({ ...prev, [tab]: true }));
  }, []);

  const ensureClientsLoaded = useCallback(async () => {
    if (clientsLoadedRef.current) return clientsRef.current;
    if (clientsLoadPromiseRef.current) return clientsLoadPromiseRef.current;

    const promise = apiFetch('/admin/clients')
      .then((data) => {
        if (!Array.isArray(data)) throw Error('节点列表格式错误');
        const nextClients = data as NotificationClient[];
        clientsRef.current = nextClients;
        setClients(nextClients);
        clientsLoadedRef.current = true;
        return nextClients;
      })
      .finally(() => {
        clientsLoadPromiseRef.current = null;
      });
    clientsLoadPromiseRef.current = promise;
    return promise;
  }, [apiFetch]);

  const loadSettingsTab = useCallback(
    async (force = false) => {
      if (!force && loadedTabs.settings) return;
      setTabBusy('settings', true);
      try {
        const settingsData = await apiFetch('/admin/settings?scope=notification');
        if (!settingsData || typeof settingsData !== 'object' || Array.isArray(settingsData))
          throw Error('通知设置格式错误');
        {
          const nextSettings = settingsData as SettingsMap;
          setSettings(nextSettings);
          setOriginalSettings(nextSettings);
          syncChannelCards(nextSettings.notification_method || 'telegram');
        }
        markTabLoaded('settings');
      } catch (error) {
        toast.error(error instanceof Error ? error.message : '通知设置加载失败');
      } finally {
        setTabBusy('settings', false);
      }
    },
    [apiFetch, loadedTabs.settings, markTabLoaded, setTabBusy, syncChannelCards],
  );

  type RuleTab = Exclude<NotificationTab, 'settings'>;
  const pendingRules = useRef(new Map<RuleTab, Promise<void>>());
  const validRules = useRef(new Set<RuleTab>());
  const loadRuleTab = useCallback(
    (tab: RuleTab, force = false) => {
      const pending = pendingRules.current.get(tab);
      if (pending) return pending;
      if (!force && validRules.current.has(tab)) return Promise.resolve();
      setTabBusy(tab, true);
      const request = Promise.all([apiFetch(`/admin/notification/${tab}`), ensureClientsLoaded()])
        .then(([rules]) => {
          if (!Array.isArray(rules)) throw Error('规则格式错误');
          if (tab === 'offline') setOfflineNotifications(rules);
          else if (tab === 'expiry') setExpiryNotifications(rules);
          else
            setLoadNotifications(
              rules.map((item) => ({ ...item, clients: Array.isArray(item.clients) ? item.clients : [] })),
            );
          validRules.current.add(tab);
          markTabLoaded(tab);
        })
        .catch(() => {
          validRules.current.delete(tab);
          setLoadedTabs((prev) => ({ ...prev, [tab]: false }));
          setSelectedClients([]);
        })
        .finally(() => {
          pendingRules.current.delete(tab);
          setTabBusy(tab, false);
        });
      pendingRules.current.set(tab, request);
      return request;
    },
    [apiFetch, ensureClientsLoaded, markTabLoaded, setTabBusy],
  );
  const loadOfflineTab = useCallback((force = false) => loadRuleTab('offline', force), [loadRuleTab]);
  const loadExpiryTab = useCallback((force = false) => loadRuleTab('expiry', force), [loadRuleTab]);
  const loadLoadTab = useCallback((force = false) => loadRuleTab('load', force), [loadRuleTab]);

  const loadActiveTab = useCallback(
    (tab: NotificationTab, force = false) => {
      if (tab === 'settings') return loadSettingsTab(force);
      if (tab === 'offline') return loadOfflineTab(force);
      if (tab === 'expiry') return loadExpiryTab(force);
      return loadLoadTab(force);
    },
    [loadExpiryTab, loadLoadTab, loadOfflineTab, loadSettingsTab],
  );

  useEffect(() => {
    void loadActiveTab(activeTab);
  }, [activeTab, loadActiveTab]);

  // ─── Offline: search + filter ───
  const notificationMap = useMemo(() => {
    const map = new Map<string, OfflineNotification>();
    offlineNotifications.forEach((n) => map.set(n.client, n));
    return map;
  }, [offlineNotifications]);

  const expiryNotificationMap = useMemo(() => {
    const map = new Map<string, ExpiryNotification>();
    expiryNotifications.forEach((n) => map.set(n.client, n));
    return map;
  }, [expiryNotifications]);

  const filteredClients = useMemo(() => {
    if (!searchTerm.trim()) return clients;
    const term = searchTerm.toLowerCase();
    return clients.filter(
      (c) =>
        c.name?.toLowerCase().includes(term) ||
        clientDisplayIp(c).toLowerCase().includes(term) ||
        c.region?.toLowerCase().includes(term),
    );
  }, [clients, searchTerm]);

  // ─── Offline: toggle ───
  const toggleOffline = async (clientUuid: string, enable: boolean) => {
    const result = await apiFetch('/admin/notification/offline/edit', {
      method: 'POST',
      body: JSON.stringify({
        client: clientUuid,
        enable,
        grace_period: notificationMap.get(clientUuid)?.grace_period ?? DEFAULT_GRACE_PERIOD_SEC,
      }),
    });
    if (result.success) {
      toast.success(enable ? '已开启离线通知' : '已关闭离线通知');
      void loadOfflineTab(true);
    } else {
      toast.error('操作失败');
    }
  };

  // ─── Offline: single edit ───
  const openEditDialog = (clientUuid: string) => {
    const existing = notificationMap.get(clientUuid);
    setEditingOffline(clientUuid);
    setEditForm({
      enable: existing?.enable || false,
      grace_period: existing?.grace_period ?? DEFAULT_GRACE_PERIOD_SEC,
    });
    setEditDialogOpen(true);
  };

  const saveSingleEdit = async () => {
    if (!editingOffline) return;
    const result = await apiFetch('/admin/notification/offline/edit', {
      method: 'POST',
      body: JSON.stringify({
        client: editingOffline,
        enable: editForm.enable,
        grace_period: editForm.grace_period,
      }),
    });
    if (result.success) {
      toast.success('已更新');
      setEditDialogOpen(false);
      void loadOfflineTab(true);
    } else {
      toast.error('更新失败');
    }
  };

  // ─── Offline: batch edit ───
  const openBatchDialog = () => {
    if (selectedClients.length === 0) {
      toast.error('请先选择服务器');
      return;
    }
    const summary=summarizeSelectionValue(selectedClients.map(id=>notificationMap.get(id)?.grace_period??DEFAULT_GRACE_PERIOD_SEC),DEFAULT_GRACE_PERIOD_SEC);
    setMixedValues(!summary.consistent);
    setBatchForm({ enable: true, grace_period: summary.value });
    setBatchDialogOpen(true);
  };

  const saveBatchEdit = async () => {
    const payload = selectedClients.map((uuid) => ({
      client: uuid,
      enable: batchForm.enable,
      grace_period: batchForm.grace_period,
    }));
    const result = await apiFetch('/admin/notification/offline/edit', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    if (result.success) {
      toast.success(`已批量更新 ${selectedClients.length} 个节点`);
      setBatchDialogOpen(false);
      setSelectedClients([]);
      void loadOfflineTab(true);
    } else {
      toast.error('批量更新失败');
    }
  };

  const allVisibleSelected =
    filteredClients.length > 0 && filteredClients.every((c) => selectedClients.includes(c.uuid));
  const toggleSelectAll = () => {
    const visible = new Set(filteredClients.map((c) => c.uuid));
    setSelectedClients((previous) =>
      allVisibleSelected ? previous.filter((id) => !visible.has(id)) : [...new Set([...previous, ...visible])],
    );
  };

  const toggleExpiry = async (clientUuid: string, enable: boolean) => {
    const existing = expiryNotificationMap.get(clientUuid);
    const result = await apiFetch('/admin/notification/expiry/edit', {
      method: 'POST',
      body: JSON.stringify({ client: clientUuid, enable, advance_days: existing?.advance_days || 7 }),
    });
    if (result.success) {
      toast.success(enable ? '已开启到期通知' : '已关闭到期通知');
      void loadExpiryTab(true);
    } else {
      toast.error('操作失败');
    }
  };

  const openExpiryEditDialog = (clientUuid: string) => {
    const existing = expiryNotificationMap.get(clientUuid);
    setEditingExpiry(clientUuid);
    setExpiryEditForm({
      enable: existing?.enable || false,
      advance_days: existing?.advance_days || 7,
    });
    setExpiryEditDialogOpen(true);
  };

  const saveExpirySingleEdit = async () => {
    if (!editingExpiry) return;
    const result = await apiFetch('/admin/notification/expiry/edit', {
      method: 'POST',
      body: JSON.stringify({
        client: editingExpiry,
        enable: expiryEditForm.enable,
        advance_days: expiryEditForm.advance_days,
      }),
    });
    if (result.success) {
      toast.success('已更新');
      setExpiryEditDialogOpen(false);
      void loadExpiryTab(true);
    } else {
      toast.error('更新失败');
    }
  };

  const openExpiryBatchDialog = () => {
    if (selectedClients.length === 0) {
      toast.error('请先选择服务器');
      return;
    }
    const summary=summarizeSelectionValue(selectedClients.map(id=>expiryNotificationMap.get(id)?.advance_days??7),7);
    setMixedValues(!summary.consistent);
    setExpiryBatchForm({ enable: true, advance_days: summary.value });
    setExpiryBatchDialogOpen(true);
  };

  const saveExpiryBatchEdit = async () => {
    const payload = selectedClients.map((uuid) => ({
      client: uuid,
      enable: expiryBatchForm.enable,
      advance_days: expiryBatchForm.advance_days,
    }));
    const result = await apiFetch('/admin/notification/expiry/edit', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    if (result.success) {
      toast.success(`已批量更新 ${selectedClients.length} 个节点`);
      setExpiryBatchDialogOpen(false);
      setSelectedClients([]);
      void loadExpiryTab(true);
    } else {
      toast.error('批量更新失败');
    }
  };

  // ─── Settings: global notification channel ───
  const updateSetting = (key: string, value: string) => {
    setSettings((prev) => ({ ...prev, [key]: value }));
  };

  const updateCredential = (key: Credential, value: string) => {
    setSettings((prev) => {
      const next = { ...prev, [key]: value };
      delete next[`${credentialPrefix(key)}_clear`];
      return next;
    });
  };
  const hint = (key: Credential, fallback: string) => {
    const field = credentialPrefix(key);
    if (settings[`${field}_clear`] === 'true') return '保存后清除';
    if (settings[`${field}_set`] !== 'true') return fallback;
    return settings[`${field}_preview`] || '已配置，留空保留';
  };
  const removeCredential = (key: Credential) => {
    const field = credentialPrefix(key);
    if (settings[`${field}_set`] !== 'true' || settings[key]) return null;
    const removing = settings[`${field}_clear`] === 'true';
    const text = removing ? '撤销清除' : '清除已保存值';
    return (
      <div className="mt-2 flex justify-end">
        <Action size="sm" tone={removing ? 'normal' : 'danger'} disabled={settingsSaving}
          aria-label={`${text} · ${credentialFields[key]}`} aria-pressed={removing}
          onClick={() => updateSetting(`${field}_clear`, removing ? 'false' : 'true')}>
          {text}
        </Action>
      </div>
    );
  };
  const pendingChanges = () => {
    const payload = { ...settings };
    delete payload.webhook_url_host;
    for (const key of credentialKeys) {
      const field = credentialPrefix(key);
      delete payload[`${field}_set`];
      delete payload[`${field}_preview`];
      if (payload[`${field}_clear`] !== 'true') delete payload[`${field}_clear`];
      if (!payload[key] || payload[key] === originalSettings[`${field}_preview`]) delete payload[key];
    }
    return getChangedSettings(payload, originalSettings);
  };
  const cannotTest = (channel: string) => settingsSaving || credentialKeys.some(key =>
    key.startsWith(channel) && settings[`${credentialPrefix(key)}_clear`] === 'true');

  const handleNotificationMethodChange = (value: string) => {
    updateSetting('notification_method', value);
    syncChannelCards(value);
  };

  const saveNotificationSettings = async () => {
    if (!loadedTabs.settings || settingsSaving) return;
    const changedSettings = pendingChanges();
    if (Object.keys(changedSettings).length === 0) {
      toast.info('没有需要保存的改动');
      return;
    }

    setSettingsSaving(true);
    try {
      const result = await apiFetch('/admin/settings', {
        method: 'POST',
        body: JSON.stringify(changedSettings),
      });
      if (result.success) {
        // Drop plaintext drafts before a refresh, including when that refresh fails.
        setSettings({});
        setOriginalSettings({});
        setLoadedTabs((prev) => ({ ...prev, settings: false }));
        await loadSettingsTab(true);
        toast.success('通知设置已保存');
      } else {
        toast.error(result.error || '保存失败');
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '保存失败');
    } finally {
      setSettingsSaving(false);
    }
  };

  // ─── Load: crud ───
  const openLoadAdd = () => {
    setEditingLoad(null);
    setLoadForm({
      name: '',
      metric: 'cpu',
      threshold: 80,
      ratio: 0.8,
      interval_min: 15,
      clients: [],
      all_clients: true,
    });
    setLoadDialogOpen(true);
  };

  const openLoadEdit = (item: LoadNotification) => {
    setEditingLoad(item);
    setLoadForm({
      ...item,
      all_clients: !item.clients || item.clients.length === 0,
    });
    setLoadDialogOpen(true);
  };

  const saveLoadNotification = async () => {
    if (!loadForm.all_clients && !loadForm.clients?.length) {
      toast.error('请选择至少一台服务器');
      return;
    }
    if (!loadForm.name?.trim()) {
      toast.error('请填写规则名称');
      return;
    }
    const payload = {
      ...loadForm,
      clients: loadForm.all_clients ? [] : loadForm.clients || [],
    };

    if (editingLoad?.id) {
      const result = await apiFetch(`/admin/notification/load/${editingLoad.id}`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (result.success) {
        toast.success('已更新');
        setLoadDialogOpen(false);
        void loadLoadTab(true);
      } else {
        toast.error('更新失败');
      }
    } else {
      const result = await apiFetch('/admin/notification/load/add', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (result.success) {
        toast.success('已添加');
        setLoadDialogOpen(false);
        void loadLoadTab(true);
      } else {
        toast.error('添加失败');
      }
    }
  };

  // ─── Test message ───
  const sendTestMessage = async () => {
    if (testingTelegram || cannotTest('telegram')) return;
    setTestingTelegram(true);
    try {
      const result = await apiFetch('/admin/test/sendMessage', {
        method: 'POST',
        body: JSON.stringify({ channel: 'telegram', settings: pendingChanges(), message: 'Donson Monitor 测试消息 - 通知配置成功!' }),
      });
      if (result.success) {
        toast.success('测试消息已发送');
      } else {
        toast.error(result.error || '发送失败');
      }
    } catch {
      toast.error('发送失败');
    } finally {
      setTestingTelegram(false);
    }
  };

  const sendTestEmail = async () => {
    setTestEmailSending(true);
    try {
      const result = await apiFetch('/admin/test/sendMessage', {
        method: 'POST',
        body: JSON.stringify({
          channel: 'email',
          settings: pendingChanges(),
          message: 'Donson Monitor 测试消息 - 邮件通知配置成功!',
          test_recipient: testRecipient.trim(),
        }),
      });
      if (result.success) {
        toast.success('测试邮件已发送');
      } else {
        toast.error(result.error || '发送失败');
      }
    } catch {
      toast.error('发送失败');
    } finally {
      setTestEmailSending(false);
    }
  };

  const sendTestWebhook = async () => {
    setTestWebhookSending(true);
    try {
      const result = await apiFetch('/admin/test/sendMessage', {
        method: 'POST',
        body: JSON.stringify({
          channel: 'webhook',
          settings: pendingChanges(),
          message: 'Donson Monitor 测试消息 - Webhook 通知配置成功!',
        }),
      });
      if (result.success) {
        toast.success('Webhook 测试消息已发送');
      } else {
        toast.error(result.error || '发送失败');
      }
    } catch {
      toast.error('发送失败');
    } finally {
      setTestWebhookSending(false);
    }
  };

  const offlineStatsCount = offlineNotifications.filter((n) => n.enable).length;
  const expiryStatsCount = expiryNotifications.filter((n) => n.enable).length;
  const notificationMethod = settings.notification_method || 'telegram';
  const webhookFormat = settings.webhook_format || 'generic';
  const webhookSecretHint =
    webhookFormat === 'feishu' || webhookFormat === 'dingtalk'
      ? '用于平台签名校验'
      : webhookFormat === 'generic'
        ? '通用格式用于 HMAC'
        : webhookFormat === 'custom'
          ? '自定义模式可留空'
          : '当前平台通常不需要 Secret';
  const showClientSearch = activeTab === 'offline' || activeTab === 'expiry';
  const retryRules = (
    <div className="sig-empty" role="alert">
      <p>无法读取通知规则</p>
      <Action onClick={() => void loadActiveTab(activeTab, true)}>重新加载</Action>
    </div>
  );
  const headerAction =
    activeTab === 'settings' ? (
      <Action
        onClick={saveNotificationSettings}
        disabled={settingsSaving || tabLoading.settings || !loadedTabs.settings}
        icon={<Save />}
        tone="primary"
      >
        {settingsSaving ? '保存中…' : '保存设置'}
      </Action>
    ) : activeTab === 'offline' ? (
      <Action
        onClick={openBatchDialog}
        disabled={!loadedTabs.offline || tabLoading.offline || selectedClients.length === 0}
        icon={<Pencil />}
        tone="normal"
      >
        批量编辑 ({selectedClients.length})
      </Action>
    ) : activeTab === 'expiry' ? (
      <Action
        onClick={openExpiryBatchDialog}
        disabled={!loadedTabs.expiry || tabLoading.expiry || selectedClients.length === 0}
        icon={<Pencil />}
        tone="normal"
      >
        批量编辑 ({selectedClients.length})
      </Action>
    ) : (
      <Action onClick={openLoadAdd} disabled={!loadedTabs.load || tabLoading.load} icon={<Plus />} tone="primary">
        新建规则
      </Action>
    );

  return (
    <div className="admin-notifications-page">
      <Flex className="admin-parent-title-row" justify="between" align="center" mb="3">
        <Flex align="center" gap="2">
          <Bell size={20} />
          <Text size="5" weight="bold">
            通知管理
          </Text>
          {loadedTabs[activeTab] && activeTab !== 'settings' && (
            <span className="mn-context">
              {activeTab === 'load'
                ? `${loadNotifications.length} 条规则`
                : `已开启 ${activeTab === 'offline' ? offlineStatsCount : expiryStatsCount} 项`}
            </span>
          )}
        </Flex>
      </Flex>

      <>
        <Flex
          className="admin-subnav-action-row"
          justify="between"
          align="center"
          wrap="wrap"
          gap="3"
          mb={showClientSearch ? '2' : '3'}
        >
          <div className="mn-tabs">
            <GlassTabs
              aria-label="通知分类"
              value={activeTab}
              onValueChange={handleTabChange}
              options={[
                { value: 'settings', label: '通道' },
                { value: 'offline', label: '离线' },
                { value: 'expiry', label: '到期' },
                { value: 'load', label: '负载' },
              ]}
            />
          </div>
          {!showClientSearch && (
            <Flex className="admin-subnav-actions" align="center" gap="2">
              {headerAction}
            </Flex>
          )}
        </Flex>

        {showClientSearch && loadedTabs[activeTab] && (
          <Flex className="notification-client-toolbar" align="center" justify="between" gap="2" mb="3">
            <FormInput
              label="搜索服务器"
              className="notification-inline-search"
              placeholder="搜索服务器"
              value={searchTerm}
              start={<Search />}
              onValueChange={(next) => setSearchTerm(next)}
            />
            <Flex className="notification-client-toolbar-actions" align="center" gap="2">
              {headerAction}
            </Flex>
          </Flex>
        )}

        <Box>
          {/* ─── Settings Tab ─── */}
          {activeTab === 'settings' && (
            <section className="mn-tab-body">
              {!tabLoading.settings && !loadedTabs.settings ? (
                <div className="sig-empty" role="alert">
                  <p>无法读取通知设置</p>
                  <Action onClick={() => void loadSettingsTab(true)}>重新加载</Action>
                </div>
              ) : tabLoading.settings ? (
                <Loading />
              ) : (
                <Flex direction="column" gap="4" inert={settingsSaving} aria-busy={settingsSaving}>
                  <SettingCard title="通知通道" defaultOpen>
                    <div className="notification-channel-row">
                      <Box>
                        <Text size="1" color="gray">
                          默认发送方式
                        </Text>
                      </Box>
                      <div className="notification-channel-controls">
                        <Choice
                          label="通知方式"
                          value={notificationMethod}
                          onValueChange={handleNotificationMethodChange}
                          options={[
                            { value: 'none', label: '关闭' },
                            { value: 'telegram', label: 'Telegram' },
                            { value: 'email', label: 'SMTP 邮件' },
                            { value: 'webhook', label: 'Webhook' },
                          ]}
                          className="notification-method-select"
                        />

                      </div>
                    </div>
                    <div className="mt-3 flex flex-wrap gap-4">
                      <Switch label="节点 IP 变更通知" checked={settings.enable_ip_change_notification === 'true'}
                        onChange={(v) => updateSetting('enable_ip_change_notification', String(v))} />
                      <Switch label="从未上报也通知" checked={settings.offline_notify_never_reported !== 'false'}
                        onChange={(v) => updateSetting('offline_notify_never_reported', String(v))} />
                    </div>
                  </SettingCard>

                  <SettingCard
                    title="SMTP 邮件通知"
                    description="发件服务器、账号和默认收件人"
                    open={smtpOpen}
                    onOpenChange={setSmtpOpen}
                  >
                    <div className="notification-email-form-grid">
                      <div className="notification-email-connection-grid">
                        <div className="notification-email-host">
                          <SettingInput
                            label="SMTP Host"
                            value={settings.email_smtp_host || ''}
                            onChange={(value) => updateSetting('email_smtp_host', value)}
                            placeholder="smtp.example.com"
                            width="24ch"
                          />
                        </div>
                        <div className="notification-email-port">
                          <SettingInput
                            label="Port"
                            value={settings.email_smtp_port || '587'}
                            onChange={(value) => updateSetting('email_smtp_port', value)}
                            type="number"
                            width="8ch"
                          />
                        </div>
                        <div data-form-item="" className="notification-email-field notification-email-security">
                          <Text className="notification-email-label" size="2" weight="medium">
                            安全模式
                          </Text>
                          <Choice
                            label="安全模式"
                            value={settings.email_smtp_security || 'starttls'}
                            onValueChange={(value) => updateSetting('email_smtp_security', value)}
                            options={[
                              { value: 'starttls', label: 'STARTTLS (587)' },
                              { value: 'tls', label: '隐式 TLS (465)' },
                            ]}
                          />
                        </div>
                        <div data-form-item="" className="notification-email-field notification-email-auth">
                          <Text className="notification-email-label" size="2" weight="medium">
                            认证方式
                          </Text>
                          <Choice
                            label="认证方式"
                            value={settings.email_smtp_auth_method || 'plain'}
                            onValueChange={(value) => updateSetting('email_smtp_auth_method', value)}
                            options={[
                              { value: 'plain', label: 'PLAIN' },
                              { value: 'login', label: 'LOGIN' },
                            ]}
                          />
                        </div>
                      </div>
                      <div className="notification-email-identity-grid">
                        <div>
                          <SettingInput
                            label="用户名"
                            value={settings.email_smtp_username || ''}
                            onChange={(value) => updateCredential('email_smtp_username', value)}
                            placeholder={hint('email_smtp_username', 'user@example.com')}
                            width="32ch"
                          />
                          {removeCredential('email_smtp_username')}
                        </div>
                        <div>
                          <SettingInput
                            label="密码"
                            type="password"
                            value={settings.email_smtp_password || ''}
                            onChange={(value) => updateCredential('email_smtp_password', value)}
                            placeholder={hint('email_smtp_password', 'SMTP 密码或授权码')}
                            width="34ch"
                          />
                          {removeCredential('email_smtp_password')}
                        </div>
                        <div>
                          <SettingInput
                            label="发件人邮箱"
                            value={settings.email_smtp_from_address || ''}
                            onChange={(value) => updateSetting('email_smtp_from_address', value)}
                            placeholder="monitor@example.com"
                            width="32ch"
                          />
                        </div>
                        <div>
                          <SettingInput
                            label="发件人名称"
                            value={settings.email_smtp_from_name || 'CF VPS Monitor'}
                            onChange={(value) => updateSetting('email_smtp_from_name', value)}
                            width="18ch"
                          />
                        </div>
                      </div>
                      <div className="notification-email-recipients">
                        <SettingTextarea
                          label="收件地址"
                          description="支持逗号、分号或换行分隔，最多 20 个"
                          value={settings.email_smtp_recipients || ''}
                          onChange={(value) => updateSetting('email_smtp_recipients', value)}
                          rows={3}
                          placeholder={'admin@example.com\nops@example.com'}
                        />
                      </div>
                      <div className="notification-email-test-row" aria-label="SMTP 测试">
                        <FormInput
                          label="测试收件人"
                          className="notification-email-test-input"
                          placeholder="测试收件人，留空使用默认收件地址"
                          value={testRecipient}
                          onValueChange={(next) => setTestRecipient(next)}
                        />
                        <Action
                          className="notification-email-test-button"
                          onClick={sendTestEmail}
                          disabled={testEmailSending || cannotTest('email')}
                          icon={<Send />}
                          tone="normal"
                        >
                          {testEmailSending ? '发送中…' : 'SMTP 测试'}
                        </Action>
                      </div>
                    </div>
                  </SettingCard>

                  <SettingCard
                    title="Telegram 通知"
                    description="机器人与接收会话"
                    open={telegramOpen}
                    onOpenChange={setTelegramOpen}
                  >
                    <div className="notification-telegram-grid">
                      <div>
                        <SettingInput
                          type="password"
                          label="Bot Token"
                          description="从 @BotFather 获取"
                          value={settings.telegram_bot_token || ''}
                          onChange={(value) => updateCredential('telegram_bot_token', value)}
                          placeholder={hint('telegram_bot_token', '输入 Bot Token')}
                          width="52ch"
                        />
                        {removeCredential('telegram_bot_token')}
                      </div>
                      <div>
                        <SettingInput
                          type="password"
                          label="Chat ID"
                          value={settings.telegram_chat_id || ''}
                          onChange={(value) => updateCredential('telegram_chat_id', value)}
                          placeholder={hint('telegram_chat_id', '群组或用户 ID')}
                          width="18ch"
                        />
                        {removeCredential('telegram_chat_id')}
                      </div>
                    </div>
                    <div className="notification-telegram-test-row" aria-label="Telegram 测试">
                      <Action
                        className="notification-telegram-test-button"
                        onClick={sendTestMessage}
                        disabled={testingTelegram || cannotTest('telegram')}
                        icon={<Send />}
                        tone="normal"
                      >
                        {testingTelegram ? '发送中…' : 'Telegram 测试'}
                      </Action>
                    </div>
                  </SettingCard>

                  <SettingCard
                    title="Webhook 通知"
                    description="HTTPS 回调地址和消息格式"
                    open={webhookOpen}
                    onOpenChange={setWebhookOpen}
                  >
                    <div className="notification-webhook-form-grid">
                      <div className="notification-webhook-url-row">
                        <div data-form-item="" className="notification-webhook-field">
                          <Text className="notification-webhook-field-label" size="2" weight="medium">
                            Webhook URL
                          </Text>
                          <Text className="notification-webhook-field-description" size="1" color="gray">
                            {settings.webhook_url_host
                              ? `当前 Host：${settings.webhook_url_host}`
                              : settings.webhook_url_set === 'true'
                                ? '已配置 URL，留空则不修改'
                                : '仅支持 HTTPS URL'}
                          </Text>
                          <FormInput
                            label="Webhook 地址"
                            value={settings.webhook_url || ''}
                            placeholder={hint('webhook_url', 'https://hooks.example.org/…')}
                            type="password"
                            autoComplete="off"
                            onValueChange={(next) => updateCredential('webhook_url', next)}
                          />
                          {removeCredential('webhook_url')}
                        </div>
                      </div>
                      <div className="notification-webhook-options-grid">
                        <div data-form-item="" className="notification-webhook-field">
                          <Text className="notification-webhook-field-label" size="2" weight="medium">
                            消息格式
                          </Text>
                          <Text className="notification-webhook-field-description" size="1" color="gray">
                            选择回调消息格式
                          </Text>
                          <Choice
                            label="消息格式"
                            value={webhookFormat}
                            onValueChange={(value) => updateSetting('webhook_format', value)}
                            options={[
                              { value: 'generic', label: '通用 JSON' },
                              { value: 'slack', label: 'Slack' },
                              { value: 'discord', label: 'Discord' },
                              { value: 'feishu', label: '飞书' },
                              { value: 'dingtalk', label: '钉钉' },
                              { value: 'wecom', label: '企业微信' },
                              { value: 'custom', label: 'Custom' },
                            ]}
                          />
                        </div>
                        <div className="notification-webhook-secret">
                          <div data-form-item="" className="notification-webhook-field">
                            <Text className="notification-webhook-field-label" size="2" weight="medium">
                              Secret
                            </Text>
                            <Text className="notification-webhook-field-description" size="1" color="gray">
                              {webhookSecretHint}
                            </Text>
                            <FormInput
                              label="签名密钥"
                              type="password"
                              value={settings.webhook_secret || ''}
                              placeholder={hint('webhook_secret', '可选')}
                              onValueChange={(next) => updateCredential('webhook_secret', next)}
                            />
                            {removeCredential('webhook_secret')}
                          </div>
                        </div>
                      </div>
                      <div className="notification-webhook-actions" aria-label="Webhook 操作">
                        {webhookFormat === 'custom' && (
                          <div className="notification-webhook-custom-grid">
                            <div data-form-item="" className="notification-webhook-field">
                              <Text className="notification-webhook-field-label" size="2" weight="medium">
                                请求方法
                              </Text>
                              <Text className="notification-webhook-field-description" size="1" color="gray">
                                GET 适合 URL 参数类接口，POST 适合请求体模板
                              </Text>
                              <Choice
                                label="请求方式"
                                value={settings.webhook_method || 'POST'}
                                onValueChange={(value) => updateSetting('webhook_method', value)}
                                options={[
                                  { value: 'POST', label: 'POST' },
                                  { value: 'GET', label: 'GET' },
                                ]}
                              />
                            </div>
                            <div data-form-item="" className="notification-webhook-field">
                              <Text className="notification-webhook-field-label" size="2" weight="medium">
                                Content-Type
                              </Text>
                              <Text className="notification-webhook-field-description" size="1" color="gray">
                                POST custom 请求使用
                              </Text>
                              <FormInput
                                label="请求内容类型"
                                value={settings.webhook_content_type || 'application/json'}
                                placeholder="application/json"
                                onValueChange={(next) => updateSetting('webhook_content_type', next)}
                              />
                            </div>
                            <div data-form-item="" className="notification-webhook-field">
                              <Text className="notification-webhook-field-label" size="2" weight="medium">
                                重试次数
                              </Text>
                              <Text className="notification-webhook-field-description" size="1" color="gray">
                                失败时最多重试 3 次
                              </Text>
                              <Choice
                                label="重试次数"
                                value={settings.webhook_retry_count || '1'}
                                onValueChange={(value) => updateSetting('webhook_retry_count', value)}
                                options={[
                                  { value: '1', label: '1' },
                                  { value: '2', label: '2' },
                                  { value: '3', label: '3' },
                                ]}
                              />
                            </div>
                            <div data-form-item="" className="notification-webhook-field">
                              <Text className="notification-webhook-field-label" size="2" weight="medium">
                                Basic Auth 用户名
                              </Text>
                              <Text className="notification-webhook-field-description" size="1" color="gray">
                                不需要认证可留空
                              </Text>
                              <FormInput
                                label="用户名"
                                value={settings.webhook_username || ''}
                                placeholder="username"
                                onValueChange={(next) => updateSetting('webhook_username', next)}
                              />
                            </div>
                            <div className="notification-webhook-field notification-webhook-wide">
                              <Text className="notification-webhook-field-label" size="2" weight="medium">
                                Headers JSON
                              </Text>
                              <Text className="notification-webhook-field-description" size="1" color="gray">
                                {settings.webhook_headers_set === 'true'
                                  ? '已保存 Headers，留空则不修改'
                                  : '键和值都必须是字符串，不要同时配置 Authorization 与 Basic Auth'}
                              </Text>
                              <textarea aria-label="Headers JSON"
                                rows={3}
                                value={settings.webhook_headers_json || ''}
                                onChange={(event) =>
                                  updateCredential('webhook_headers_json', event.target.value)
                                }
                                placeholder={hint('webhook_headers_json', '{"X-Token":"…"}')}
                              />
                              {removeCredential('webhook_headers_json')}
                            </div>
                            <label className="notification-webhook-field notification-webhook-wide">
                              <Text className="notification-webhook-field-label" size="2" weight="medium">
                                Body 模板
                              </Text>
                              <Text className="notification-webhook-field-description" size="1" color="gray">
                                {'可用变量：{{title}} {{message}} {{event}} {{client}} {{time}} {{emoji}} {{source}}'}
                              </Text>
                              <textarea
                                rows={4}
                                value={
                                  settings.webhook_body_template || '{"message":"{{message}}","title":"{{title}}"}'
                                }
                                onChange={(event) => updateSetting('webhook_body_template', event.target.value)}
                              />
                            </label>
                            <div data-form-item="" className="notification-webhook-field">
                              <Text className="notification-webhook-field-label" size="2" weight="medium">
                                Basic Auth 密码
                              </Text>
                              <Text className="notification-webhook-field-description" size="1" color="gray">
                                {settings.webhook_password_set === 'true' ? '已保存密码，留空则不修改' : '可选'}
                              </Text>
                              <FormInput
                                label="密码"
                                type="password"
                                value={settings.webhook_password || ''}
                                placeholder={hint('webhook_password', '可选')}
                                onValueChange={(next) => updateCredential('webhook_password', next)}
                              />
                              {removeCredential('webhook_password')}
                            </div>
                          </div>
                        )}
                        <Action
                          className="notification-webhook-test-button"
                          onClick={sendTestWebhook}
                          disabled={testWebhookSending || cannotTest('webhook')}
                          icon={<Send />}
                          tone="normal"
                        >
                          {testWebhookSending ? '发送中…' : 'Webhook 测试'}
                        </Action>
                      </div>
                    </div>
                  </SettingCard>
                </Flex>
              )}
            </section>
          )}

          {/* ─── Offline Tab ─── */}
          {activeTab === 'offline' && (
            <section className="mn-tab-body">
              {tabLoading.offline ? (
                <Loading />
              ) : !loadedTabs.offline ? (
                retryRules
              ) : (
                <>
                  {filteredClients.length === 0 ? (
                    <Flex justify="center" py="6">
                      <Text color="gray">暂无匹配的服务器</Text>
                    </Flex>
                  ) : (
                    <div className="mn-notification-list">
                      <Table.Root className="notification-config-table mn-offline" variant="surface">
                        <Table.Header>
                          <Table.Row>
                            <Table.ColumnHeaderCell width="40px">
                              <div className="sig-select-item">
                                <Checkbox
                                  size="sm"
                                  label="全选"
                                  checked={allVisibleSelected}
                                  onChange={toggleSelectAll}
                                />
                              </div>
                            </Table.ColumnHeaderCell>
                            <Table.ColumnHeaderCell>服务器</Table.ColumnHeaderCell>
                            <Table.ColumnHeaderCell width="76px">
                              <NotificationTableHeader label="状态" />
                            </Table.ColumnHeaderCell>
                            <Table.ColumnHeaderCell width="112px">
                              <NotificationTableHeader label="宽限期" unit="秒" />
                            </Table.ColumnHeaderCell>
                            <Table.ColumnHeaderCell width="170px">
                              <NotificationTableHeader label="最后通知" />
                            </Table.ColumnHeaderCell>
                            <Table.ColumnHeaderCell width="132px">
                              <NotificationTableHeader label="操作" />
                            </Table.ColumnHeaderCell>
                          </Table.Row>
                        </Table.Header>
                        <Table.Body>
                          {filteredClients.map((client) => {
                            const notification = notificationMap.get(client.uuid);
                            const displayIp = clientDisplayIp(client);
                            const enabled = notification?.enable || false;
                            const gracePeriod = notification?.grace_period ?? DEFAULT_GRACE_PERIOD_SEC;
                            const lastNotified = notification?.last_notified;
                            const lastNotifiedText = lastNotified
                              ? new Date(lastNotified).getFullYear() < 2000
                                ? '从未触发'
                                : new Date(lastNotified).toLocaleString('zh-CN')
                              : '-';

                            return (
                              <Table.Row key={client.uuid}>
                                <Table.Cell>
                                  <div className="sig-select-item">
                                    <Checkbox
                                      size="sm"
                                      label={'选择 ' + client.name}
                                      checked={selectedClients.includes(client.uuid)}
                                      onChange={(checked) => {
                                        if (checked) {
                                          setSelectedClients([...selectedClients, client.uuid]);
                                        } else {
                                          setSelectedClients(selectedClients.filter((id) => id !== client.uuid));
                                        }
                                      }}
                                    />
                                  </div>
                                </Table.Cell>
                                <Table.Cell>
                                  <Text size="2" weight="medium">
                                    {client.name || '未命名'}
                                  </Text>
                                  {displayIp && (
                                    <Text size="1" color="gray" ml="2">
                                      {displayIp}
                                    </Text>
                                  )}
                                </Table.Cell>
                                <Table.Cell>
                                  <div className="sig-select-item">
                                    <Switch
                                      size="sm"
                                      label={client.name + ' 通知'}
                                      checked={enabled}
                                      disabled={mutating}
                                      onChange={(v) => void mutate(() => toggleOffline(client.uuid, v))}
                                    />
                                  </div>
                                </Table.Cell>
                                <Table.Cell>
                                  <Text size="2">{gracePeriod}</Text>
                                </Table.Cell>
                                <Table.Cell>
                                  <Text size="1" color="gray">
                                    {lastNotifiedText}
                                  </Text>
                                </Table.Cell>
                                <Table.Cell>
                                  <Action
                                    onClick={() => openEditDialog(client.uuid)}
                                    className="w-10 !px-0"
                                    title="编辑"
                                    aria-label="编辑"
                                    icon={<Pencil />}
                                  />
                                </Table.Cell>
                              </Table.Row>
                            );
                          })}
                        </Table.Body>
                      </Table.Root>
                    </div>
                  )}
                </>
              )}
            </section>
          )}

          {/* ─── Expiry Tab ─── */}
          {activeTab === 'expiry' && (
            <section className="mn-tab-body">
              {tabLoading.expiry ? (
                <Loading />
              ) : !loadedTabs.expiry ? (
                retryRules
              ) : (
                <>
                  {filteredClients.length === 0 ? (
                    <Flex justify="center" py="6">
                      <Text color="gray">暂无匹配的服务器</Text>
                    </Flex>
                  ) : (
                    <div className="mn-notification-list">
                      <Table.Root className="notification-config-table mn-expiry" variant="surface">
                        <Table.Header>
                          <Table.Row>
                            <Table.ColumnHeaderCell width="40px">
                              <div className="sig-select-item">
                                <Checkbox
                                  size="sm"
                                  label="全选"
                                  checked={allVisibleSelected}
                                  onChange={toggleSelectAll}
                                />
                              </div>
                            </Table.ColumnHeaderCell>
                            <Table.ColumnHeaderCell>服务器</Table.ColumnHeaderCell>
                            <Table.ColumnHeaderCell width="76px">
                              <NotificationTableHeader label="状态" />
                            </Table.ColumnHeaderCell>
                            <Table.ColumnHeaderCell width="112px">
                              <NotificationTableHeader label="提前提醒" unit="天" />
                            </Table.ColumnHeaderCell>
                            <Table.ColumnHeaderCell width="150px">
                              <NotificationTableHeader label="到期时间" />
                            </Table.ColumnHeaderCell>
                            <Table.ColumnHeaderCell width="170px">
                              <NotificationTableHeader label="最后通知" />
                            </Table.ColumnHeaderCell>
                            <Table.ColumnHeaderCell width="132px">
                              <NotificationTableHeader label="操作" />
                            </Table.ColumnHeaderCell>
                          </Table.Row>
                        </Table.Header>
                        <Table.Body>
                          {filteredClients.map((client) => {
                            const notification = expiryNotificationMap.get(client.uuid);
                            const displayIp = clientDisplayIp(client);
                            const enabled = notification?.enable || false;
                            const advanceDays = notification?.advance_days || 7;
                            const lastNotified = notification?.last_notified;
                            const lastNotifiedText = lastNotified
                              ? new Date(lastNotified).getFullYear() < 2000
                                ? '从未触发'
                                : new Date(lastNotified).toLocaleString('zh-CN')
                              : '-';
                            const expiredAtText = client.expired_at
                              ? new Date(client.expired_at).toLocaleDateString('zh-CN')
                              : '未设置';

                            return (
                              <Table.Row key={client.uuid}>
                                <Table.Cell>
                                  <div className="sig-select-item">
                                    <Checkbox
                                      size="sm"
                                      label={'选择 ' + client.name}
                                      checked={selectedClients.includes(client.uuid)}
                                      onChange={(checked) => {
                                        if (checked) {
                                          setSelectedClients([...selectedClients, client.uuid]);
                                        } else {
                                          setSelectedClients(selectedClients.filter((id) => id !== client.uuid));
                                        }
                                      }}
                                    />
                                  </div>
                                </Table.Cell>
                                <Table.Cell>
                                  <Text size="2" weight="medium">
                                    {client.name || '未命名'}
                                  </Text>
                                  {displayIp && (
                                    <Text size="1" color="gray" ml="2">
                                      {displayIp}
                                    </Text>
                                  )}
                                </Table.Cell>
                                <Table.Cell>
                                  <div className="sig-select-item">
                                    <Switch
                                      size="sm"
                                      label={client.name + ' 通知'}
                                      checked={enabled}
                                      disabled={mutating}
                                      onChange={(v) => void mutate(() => toggleExpiry(client.uuid, v))}
                                    />
                                  </div>
                                </Table.Cell>
                                <Table.Cell>
                                  <Text size="2">{advanceDays} 天</Text>
                                </Table.Cell>
                                <Table.Cell>
                                  <Text size="1" color={client.expired_at ? 'gray' : 'amber'}>
                                    {expiredAtText}
                                  </Text>
                                </Table.Cell>
                                <Table.Cell>
                                  <Text size="1" color="gray">
                                    {lastNotifiedText}
                                  </Text>
                                </Table.Cell>
                                <Table.Cell>
                                  <Action
                                    onClick={() => openExpiryEditDialog(client.uuid)}
                                    className="w-10 !px-0"
                                    title="编辑"
                                    aria-label="编辑"
                                    icon={<Pencil />}
                                  />
                                </Table.Cell>
                              </Table.Row>
                            );
                          })}
                        </Table.Body>
                      </Table.Root>
                    </div>
                  )}
                </>
              )}
            </section>
          )}

          {/* ─── Load Tab ─── */}
          {activeTab === 'load' && (
            <section className="mn-tab-body">
              {tabLoading.load ? (
                <Loading />
              ) : !loadedTabs.load ? (
                retryRules
              ) : loadNotifications.length === 0 ? (
                <Flex justify="center" py="6" direction="column" align="center" gap="2">
                  <TrendingUp size={32} color="var(--gray-6)" />
                  <Text color="gray">暂无负载通知规则</Text>
                </Flex>
              ) : (
                <div className="mn-notification-list">
                  <Table.Root className="notification-config-table notification-load-table" variant="surface">
                    <Table.Header>
                      <Table.Row>
                        <Table.ColumnHeaderCell width="280px">名称</Table.ColumnHeaderCell>
                        <Table.ColumnHeaderCell width="88px">
                          <NotificationTableHeader label="指标" />
                        </Table.ColumnHeaderCell>
                        <Table.ColumnHeaderCell width="88px">
                          <NotificationTableHeader label="阈值" unit="%" />
                        </Table.ColumnHeaderCell>
                        <Table.ColumnHeaderCell width="88px">
                          <NotificationTableHeader label="达标率" />
                        </Table.ColumnHeaderCell>
                        <Table.ColumnHeaderCell width="112px">
                          <NotificationTableHeader label="监测间隔" unit="分钟" />
                        </Table.ColumnHeaderCell>
                        <Table.ColumnHeaderCell width="100px">
                          <NotificationTableHeader label="范围" />
                        </Table.ColumnHeaderCell>
                        <Table.ColumnHeaderCell width="132px">
                          <NotificationTableHeader label="操作" />
                        </Table.ColumnHeaderCell>
                      </Table.Row>
                    </Table.Header>
                    <Table.Body>
                      {loadNotifications.map((item) => (
                        <Table.Row key={item.id}>
                          <Table.Cell style={{ maxWidth: 280 }}>
                            <Text
                              size="2"
                              weight="medium"
                              style={{
                                display: 'block',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              {item.name || '未命名规则'}
                            </Text>
                          </Table.Cell>
                          <Table.Cell>
                            <Badge variant="soft" size="1">
                              {item.metric || 'cpu'}
                            </Badge>
                          </Table.Cell>
                          <Table.Cell>
                            <Text size="2">{item.threshold || 80}%</Text>
                          </Table.Cell>
                          <Table.Cell>
                            <Text size="2">{((item.ratio || 0.8) * 100).toFixed(0)}%</Text>
                          </Table.Cell>
                          <Table.Cell>
                            <Text size="2">{item.interval_min || 15} min</Text>
                          </Table.Cell>
                          <Table.Cell>
                            <Badge
                              variant="soft"
                              size="1"
                              color={item.all_clients || !item.clients || item.clients.length === 0 ? 'blue' : 'amber'}
                            >
                              {item.all_clients || !item.clients || item.clients.length === 0
                                ? '全节点'
                                : `${item.clients?.length || 0} 节点`}
                            </Badge>
                          </Table.Cell>
                          <Table.Cell>
                            <Flex gap="1" wrap="nowrap" style={{ whiteSpace: 'nowrap' }}>
                              <Action
                                onClick={() => openLoadEdit(item)}
                                aria-label="编辑规则"
                                className="w-10 !px-0"
                                icon={<Pencil />}
                              />
                              <Action
                                onClick={() => setDeletingRule(item)}
                                aria-label="删除规则"
                                className="w-10 !px-0"
                                icon={<Trash2 />}
                                tone="danger"
                              />
                            </Flex>
                          </Table.Cell>
                        </Table.Row>
                      ))}
                    </Table.Body>
                  </Table.Root>
                </div>
              )}
            </section>
          )}
        </Box>
      </>

      <GlassDialog
        alert
        open={!!deletingRule}
        onOpenChange={(v) => {
          if (!v && !mutating) setDeletingRule(null);
        }}
      >
        <GlassDialogContent>
          <GlassDialogTitle>删除负载规则？</GlassDialogTitle>
          <GlassDialogDescription>将停止监测“{deletingRule?.name}”。</GlassDialogDescription>
          <GlassDialogFooter>
            <GlassDialogClose disabled={mutating}>取消</GlassDialogClose>
            <GlassDialogClose
              variant="solid"
              disabled={mutating}
              action={async () => {
                if (!deletingRule) return;
                const id = deletingRule.id;
                const result = await apiFetch(`/admin/notification/load/${id}`, { method: 'DELETE' }).catch(() => null);
                if (!result?.success) {
                  toast.error('删除失败');
                  throw Error('delete_failed');
                }
                toast.success('已删除');
                setDeletingRule(null);
                void loadLoadTab(true);
              }}
            >
              删除规则
            </GlassDialogClose>
          </GlassDialogFooter>
        </GlassDialogContent>
      </GlassDialog>
      {/* ─── Offline Single Edit Dialog ─── */}
      <GlassDialog open={editDialogOpen} onOpenChange={setEditDialogOpen}>
        <GlassDialogContent className="mn-dialog ">
          <GlassDialogTitle>编辑离线通知</GlassDialogTitle>
          <GlassDialogDescription>
            {editingOffline && (
              <Text size="2">{clients.find((c) => c.uuid === editingOffline)?.name || editingOffline}</Text>
            )}
          </GlassDialogDescription>
          <div className="mn-form-scroll min-h-0 overflow-y-auto">
            <Flex direction="column" gap="3">
              <label>
                <Text size="2" weight="bold">
                  状态
                </Text>
                <Flex mt="1">
                  <div className="sig-select-item">
                    <Switch
                      size="sm"
                      label="启用通知"
                      checked={editForm.enable}
                      onChange={(v) => setEditForm({ ...editForm, enable: v })}
                    />
                  </div>
                  <Text size="2" ml="2" color="gray">
                    {editForm.enable ? '已开启' : '已关闭'}
                  </Text>
                </Flex>
              </label>
              <div data-form-item="">
                <Text size="2" weight="bold">
                  宽限期 (秒)
                </Text>
                <FormInput
                  label="离线宽限期"
                  type="number"
                  value={editForm.grace_period}
                  onValueChange={(next) => setEditForm({ ...editForm, grace_period: Number(next) })}
                />
                <Text size="1" color="gray" mt="1">
                  服务器离线超过该时间后才会发送通知，避免网络抖动误报
                </Text>
              </div>
            </Flex>
            <Flex gap="2" justify="end" mt="4">
              <Action onClick={() => setEditDialogOpen(false)} tone="normal">
                取消
              </Action>
              <Action disabled={mutating} onClick={() => void mutate(saveSingleEdit)} tone="primary">
                保存
              </Action>
            </Flex>
          </div>
        </GlassDialogContent>
      </GlassDialog>

      {/* ─── Batch Edit Dialog ─── */}
      <GlassDialog open={batchDialogOpen} onOpenChange={setBatchDialogOpen}>
        <GlassDialogContent className="mn-dialog ">
          <GlassDialogTitle>批量编辑离线通知</GlassDialogTitle>
          <GlassDialogDescription>将为 {selectedClients.length} 个选中节点统一设置离线通知参数{mixedValues?'，现有宽限期不一致':''}</GlassDialogDescription>
          <div className="mn-form-scroll min-h-0 overflow-y-auto">
            <Flex direction="column" gap="3">
              <label>
                <Text size="2" weight="bold">
                  状态
                </Text>
                <Flex mt="1">
                  <div className="sig-select-item">
                    <Switch
                      size="sm"
                      label="启用通知"
                      checked={batchForm.enable}
                      onChange={(v) => setBatchForm({ ...batchForm, enable: v })}
                    />
                  </div>
                  <Text size="2" ml="2" color="gray">
                    {batchForm.enable ? '开启' : '关闭'}
                  </Text>
                </Flex>
              </label>
              <div data-form-item="">
                <Text size="2" weight="bold">
                  宽限期 (秒)
                </Text>
                <FormInput
                  label="批量宽限期"
                  type="number"
                  value={batchForm.grace_period}
                  onValueChange={(next) => setBatchForm({ ...batchForm, grace_period: Number(next) })}
                />
              </div>
            </Flex>
            <Flex gap="2" justify="end" mt="4">
              <Action onClick={() => setBatchDialogOpen(false)} tone="normal">
                取消
              </Action>
              <Action disabled={mutating} onClick={() => void mutate(saveBatchEdit)} tone="primary">
                保存 ({selectedClients.length} 节点)
              </Action>
            </Flex>
          </div>
        </GlassDialogContent>
      </GlassDialog>

      {/* ─── Expiry Single Edit Dialog ─── */}
      <GlassDialog open={expiryEditDialogOpen} onOpenChange={setExpiryEditDialogOpen}>
        <GlassDialogContent className="mn-dialog ">
          <GlassDialogTitle>编辑到期通知</GlassDialogTitle>
          <GlassDialogDescription>
            {editingExpiry && (
              <Text size="2">{clients.find((c) => c.uuid === editingExpiry)?.name || editingExpiry}</Text>
            )}
          </GlassDialogDescription>
          <div className="mn-form-scroll min-h-0 overflow-y-auto">
            <Flex direction="column" gap="3">
              <label>
                <Text size="2" weight="bold">
                  状态
                </Text>
                <Flex mt="1">
                  <div className="sig-select-item">
                    <Switch
                      size="sm"
                      label="启用通知"
                      checked={expiryEditForm.enable}
                      onChange={(v) => setExpiryEditForm({ ...expiryEditForm, enable: v })}
                    />
                  </div>
                  <Text size="2" ml="2" color="gray">
                    {expiryEditForm.enable ? '已开启' : '已关闭'}
                  </Text>
                </Flex>
              </label>
              <div data-form-item="">
                <Text size="2" weight="bold">
                  提前天数
                </Text>
                <FormInput
                  label="提前提醒天数"
                  type="number"
                  min="1"
                  max="365"
                  value={expiryEditForm.advance_days}
                  onValueChange={(next) => setExpiryEditForm({ ...expiryEditForm, advance_days: Number(next) })}
                />
                <Text size="1" color="gray" mt="1">
                  节点到期前进入该天数窗口时发送一次提醒
                </Text>
              </div>
            </Flex>
            <Flex gap="2" justify="end" mt="4">
              <Action onClick={() => setExpiryEditDialogOpen(false)} tone="normal">
                取消
              </Action>
              <Action disabled={mutating} onClick={() => void mutate(saveExpirySingleEdit)} tone="primary">
                保存
              </Action>
            </Flex>
          </div>
        </GlassDialogContent>
      </GlassDialog>

      {/* ─── Expiry Batch Edit Dialog ─── */}
      <GlassDialog open={expiryBatchDialogOpen} onOpenChange={setExpiryBatchDialogOpen}>
        <GlassDialogContent className="mn-dialog ">
          <GlassDialogTitle>批量编辑到期通知</GlassDialogTitle>
          <GlassDialogDescription>将为 {selectedClients.length} 个选中节点统一设置到期提醒参数{mixedValues?'，现有提前天数不一致':''}</GlassDialogDescription>
          <div className="mn-form-scroll min-h-0 overflow-y-auto">
            <Flex direction="column" gap="3">
              <label>
                <Text size="2" weight="bold">
                  状态
                </Text>
                <Flex mt="1">
                  <div className="sig-select-item">
                    <Switch
                      size="sm"
                      label="启用通知"
                      checked={expiryBatchForm.enable}
                      onChange={(v) => setExpiryBatchForm({ ...expiryBatchForm, enable: v })}
                    />
                  </div>
                  <Text size="2" ml="2" color="gray">
                    {expiryBatchForm.enable ? '开启' : '关闭'}
                  </Text>
                </Flex>
              </label>
              <div data-form-item="">
                <Text size="2" weight="bold">
                  提前天数
                </Text>
                <FormInput
                  label="批量提前提醒天数"
                  type="number"
                  min="1"
                  max="365"
                  value={expiryBatchForm.advance_days}
                  onValueChange={(next) => setExpiryBatchForm({ ...expiryBatchForm, advance_days: Number(next) })}
                />
              </div>
            </Flex>
            <Flex gap="2" justify="end" mt="4">
              <Action onClick={() => setExpiryBatchDialogOpen(false)} tone="normal">
                取消
              </Action>
              <Action disabled={mutating} onClick={() => void mutate(saveExpiryBatchEdit)} tone="primary">
                保存 ({selectedClients.length} 节点)
              </Action>
            </Flex>
          </div>
        </GlassDialogContent>
      </GlassDialog>

      {/* ─── Load Add/Edit Dialog ─── */}
      <GlassDialog open={loadDialogOpen} onOpenChange={setLoadDialogOpen}>
        <GlassDialogContent className="mn-dialog !w-[min(34rem,calc(100%-2rem))]">
          <GlassDialogTitle>{editingLoad ? '编辑负载通知规则' : '新建负载通知规则'}</GlassDialogTitle>
          <div className="mn-form-scroll min-h-0 overflow-y-auto">
            <Flex direction="column" gap="3">
              <div data-form-item="">
                <Text size="2" weight="bold">
                  规则名称
                </Text>
                <FormInput
                  label="规则名称"
                  placeholder="CPU 高负载告警"
                  value={loadForm.name || ''}
                  onValueChange={(next) => setLoadForm({ ...loadForm, name: next })}
                />
              </div>
              <div data-form-item="">
                <Text size="2" weight="bold">
                  监测指标
                </Text>
                <Choice
                  label="负载指标"
                  value={loadForm.metric || 'cpu'}
                  onValueChange={(v) => setLoadForm({ ...loadForm, metric: v })}
                  options={[
                    { value: 'cpu', label: 'CPU 使用率' },
                    { value: 'ram', label: '内存使用率' },
                    { value: 'load', label: '系统负载' },
                    { value: 'disk', label: '磁盘使用率' },
                    { value: 'temp', label: '温度' },
                  ]}
                />
              </div>
              <Flex gap="3">
                <div data-form-item="" style={{ flex: 1 }}>
                  <Text size="2" weight="bold">
                    阈值 (%)
                  </Text>
                  <FormInput
                    label="阈值"
                    type="number"
                    value={loadForm.threshold ?? 80}
                    onValueChange={(next) => setLoadForm({ ...loadForm, threshold: Number(next) })}
                  />
                </div>
                <div data-form-item="" style={{ flex: 1 }}>
                  <Text size="2" weight="bold">
                    达标率
                  </Text>
                  <FormInput
                    label="超标比例"
                    type="number"
                    min={0}
                    max={1}
                    step={0.1}
                    value={loadForm.ratio ?? 0.8}
                    onValueChange={(next) => setLoadForm({ ...loadForm, ratio: Number(next) })}
                  />
                  <Text size="1" color="gray">
                    监测窗口内超标采样比例，0.8 表示 80% 采样超标时触发
                  </Text>
                </div>
              </Flex>
              <div data-form-item="">
                <Text size="2" weight="bold">
                  监测间隔 (分钟)
                </Text>
                <FormInput
                  label="监测间隔"
                  type="number"
                  min={1}
                  max={240}
                  value={loadForm.interval_min ?? 15}
                  onValueChange={(next) => setLoadForm({ ...loadForm, interval_min: Number(next) })}
                />
              </div>
              <label>
                <Flex align="center" gap="2">
                  <div className="sig-select-item">
                    <Switch
                      size="sm"
                      label="应用到所有服务器"
                      checked={loadForm.all_clients === true}
                      onChange={(v) => setLoadForm({ ...loadForm, all_clients: v })}
                    />
                  </div>
                  <Text size="2" weight="bold">
                    应用到所有服务器
                  </Text>
                </Flex>
              </label>
              {!loadForm.all_clients && (
                <fieldset className="mn-targets">
                  <legend>选择服务器</legend>
                  {clients.map((client) => (
                    <Checkbox
                      key={client.uuid}
                      label={client.name || '未命名'}
                      checked={loadForm.clients?.includes(client.uuid) ?? false}
                      onChange={(checked) =>
                        setLoadForm((prev) => ({
                          ...prev,
                          clients: checked
                            ? [...new Set([...(prev.clients || []), client.uuid])]
                            : (prev.clients || []).filter((id) => id !== client.uuid),
                        }))
                      }
                    />
                  ))}
                  {!clients.length && <span>暂无可选服务器</span>}
                </fieldset>
              )}
            </Flex>
            <Flex gap="2" justify="end" mt="4">
              <Action onClick={() => setLoadDialogOpen(false)} tone="normal">
                取消
              </Action>
              <Action disabled={mutating} onClick={() => void mutate(saveLoadNotification)} tone="primary">
                {editingLoad ? '保存' : '创建'}
              </Action>
            </Flex>
          </div>
        </GlassDialogContent>
      </GlassDialog>
    </div>
  );
}
