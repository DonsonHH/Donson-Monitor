import { Action } from '@/signal/Forms';
import { GlassActionButton, GlassButton } from '@/components/liquid-glass';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useOutletContext } from 'react-router-dom';
import { Box, Flex, Text } from '@radix-ui/themes';
import { Download, RotateCcw, Save, Upload } from 'lucide-react';
import { toast } from '@/components/liquid-glass/glass-toast';
import Loading from '../../components/Loading';
import { useApi } from '../../contexts/AuthContext';
import { SettingCard, SettingInput } from '../../components/admin/SettingCard';
import { getChangedSettings, type SettingsMap } from '../../utils/settingsDiff';
import { usePasswordPrompt } from '@/signal/PasswordPrompt';
import { notifyPublicDataUpdated } from '../../utils/publicDataEvents';
import { requestMfaStepUp, runWithMfaStepUpRetry } from '../../utils/mfa';
import { buildApiRequest } from '../../utils/api';
import type { SettingsLayoutOutletContext } from './SettingsLayout';

const MIN_BACKUP_PASSWORD_LENGTH = 6;
const MAX_LOGO_BYTES = 1024 * 1024;

function backupEncryptPasswordError(password: string): string | null {
  if (Array.from(password).length < MIN_BACKUP_PASSWORD_LENGTH)
    return `备份密码至少需要 ${MIN_BACKUP_PASSWORD_LENGTH} 位`;
  return null;
}

export default function SettingsSite() {
  const { prompt, requestPassword } = usePasswordPrompt();
  const apiFetch = useApi();
  const { setAction, invalidateSettings, settingsCache, loadSettingsScope, setSettingsScope } =
    useOutletContext<SettingsLayoutOutletContext>();
  const [settings, setSettings] = useState<SettingsMap>(() => settingsCache.site || {});
  const [originalSettings, setOriginalSettings] = useState<SettingsMap>(() => settingsCache.site || {});
  const [loading, setLoading] = useState(!settingsCache.site);
  const [loadError, setLoadError] = useState(false);
  const [attempt, retry] = useState(0);
  const [saving, setSaving] = useState(false);
  const [logoSaving, setLogoSaving] = useState(false);
  const logoInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let current = true;
    setLoadError(false);
    loadSettingsScope('site')
      .then((nextSettings) => {
        if (!current) return;
        setSettings(nextSettings);
        setOriginalSettings(nextSettings);
      })
      .catch(() => {
        if (current) setLoadError(true);
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [attempt, loadSettingsScope]);

  const updateSetting = (key: string, value: string) => {
    setSettings((prev) => ({ ...prev, [key]: value }));
  };

  const handleSave = useCallback(async () => {
    if (loading || loadError || saving) throw new Error('设置暂不可用');
    const changedSettings = getChangedSettings(settings, originalSettings);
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
        setOriginalSettings((prev) => ({ ...prev, ...changedSettings }));
        setSettingsScope('site', { ...settings, ...changedSettings });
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

  const downloadBackupFile = async (filename: string, backupPassword: string) => {
    const response = await runWithMfaStepUpRetry(() => {
      const { url: requestUrl, init } = buildApiRequest('/admin/download/backup', {
        method: 'POST',
        body: JSON.stringify({ backup_password: backupPassword }),
      });
      return fetch(requestUrl, init);
    }, requestMfaStepUp);
    if (!response.ok) {
      const error = await response.json().catch(() => null);
      throw new Error(error?.error || '下载失败');
    }

    const blob = await response.blob();
    const blobUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = blobUrl;
    link.download = filename;
    link.click();
    URL.revokeObjectURL(blobUrl);
  };

  const handleDownloadBackup = async () => {
    const password = await requestPassword('请为导出文件设置独立密码，至少 6 位。', {
      autocomplete: 'new-password',
      validate: backupEncryptPasswordError,
    });
    if (!password) return;

    try {
      await downloadBackupFile(`cf-monitor-encrypted-backup-${new Date().toISOString().slice(0, 10)}.json`, password);
      toast.success('加密配置已下载，请保存好备份密码');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '备份下载失败');
    }
  };

  const handleUploadBackup = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    try {
      const data = JSON.parse(await file.text());
      const password = await requestPassword('请输入该备份文件的加密密码', {
        autocomplete: 'off',
      });
      if (!password) return;
      const beforeRestorePassword = await requestPassword(
        '恢复前会自动下载当前配置的加密备份。请设置临时备份文件密码，至少 6 位。',
        {
          autocomplete: 'new-password',
          validate: backupEncryptPasswordError,
        },
      );
      if (!beforeRestorePassword) return;
      await downloadBackupFile(
        `cf-monitor-before-restore-${new Date().toISOString().slice(0, 10)}.json`,
        beforeRestorePassword,
      );
      const result = await apiFetch('/admin/upload/backup?confirm_restore=true&acknowledge_overwrite=true', {
        method: 'POST',
        body: JSON.stringify({
          backup: data,
          backup_password: password,
          confirm_restore: true,
          acknowledge_overwrite: true,
        }),
      });

      if (!result.success) {
        toast.error(result.error || '恢复失败');
        return;
      }

      toast.success('备份已恢复');
      invalidateSettings();
      notifyPublicDataUpdated();
      setLoading(true);
      retry((previous) => previous + 1);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '备份文件格式错误');
    } finally {
      event.target.value = '';
    }
  };

  const handleUploadLogo = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
      toast.error('Logo 只支持 PNG、JPG、WebP');
      event.target.value = '';
      return;
    }
    if (file.size > MAX_LOGO_BYTES) {
      toast.error('Logo 不能超过 1MB');
      event.target.value = '';
      return;
    }

    const form = new FormData();
    form.append('file', file);
    setLogoSaving(true);
    try {
      const result = await apiFetch('/admin/site-logo', { method: 'POST', body: form });
      const siteLogoUrl = typeof result.site_logo_url === 'string' ? result.site_logo_url : '';
      setSettings((prev) => ({ ...prev, site_logo_url: siteLogoUrl }));
      setOriginalSettings((prev) => ({ ...prev, site_logo_url: siteLogoUrl }));
      setSettingsScope('site', { ...originalSettings, site_logo_url: siteLogoUrl });
      notifyPublicDataUpdated();
      toast.success('Logo 已上传');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Logo 上传失败');
    } finally {
      setLogoSaving(false);
      event.target.value = '';
    }
  };

  const handleResetLogo = async () => {
    setLogoSaving(true);
    try {
      await apiFetch('/admin/site-logo/reset', { method: 'POST' });
      setSettings((prev) => ({ ...prev, site_logo_url: '' }));
      setOriginalSettings((prev) => ({ ...prev, site_logo_url: '' }));
      setSettingsScope('site', { ...originalSettings, site_logo_url: '' });
      notifyPublicDataUpdated();
      toast.success('已恢复默认 Logo');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '恢复默认 Logo 失败');
    } finally {
      setLogoSaving(false);
    }
  };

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
      {prompt}
      <SettingCard title="基本信息" defaultOpen>
        <Box style={{ marginBottom: 16 }}>
          <Text size="2" weight="medium" style={{ display: 'block', marginBottom: 4 }}>
            站点 Logo
          </Text>
          <Text size="1" color="gray" style={{ display: 'block', marginBottom: 8 }}>
            支持 PNG、JPG、WebP，最多 1 MB。
          </Text>
          <Flex align="center" gap="3" wrap="wrap">
            <Box className="site-logo-preview">
              <img src={settings.site_logo_url || '/favicon.svg'} alt="" />
            </Box>
            <Flex gap="2" wrap="wrap">
              <input
                ref={logoInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                style={{ display: 'none' }}
                onChange={handleUploadLogo}
              />
              <Action
                disabled={logoSaving}
                onClick={() => logoInputRef.current?.click()}
                icon={<Upload />}
                tone="normal"
              >
                {logoSaving ? '处理中...' : '上传 Logo'}
              </Action>
              <Action
                disabled={logoSaving || !settings.site_logo_url}
                onClick={handleResetLogo}
                icon={<RotateCcw />}
                tone="normal"
              >
                恢复默认
              </Action>
            </Flex>
          </Flex>
        </Box>
        <div className="mn-site-fields">
          <SettingInput
            label="站点标题"
            value={settings.site_title || ''}
            onChange={(value) => updateSetting('site_title', value)}
            placeholder="Donson Monitor"
          />
          <SettingInput
            label="站点副标题"
            value={settings.site_subtitle || ''}
            onChange={(value) => updateSetting('site_subtitle', value)}
            placeholder="服务器与网站状态"
          />
          <SettingInput
            label="站点描述"
            value={settings.site_description || ''}
            onChange={(value) => updateSetting('site_description', value)}
            placeholder="服务器监控探针"
          />
          <SettingInput
            label="语言"
            value={settings.language || 'zh-CN'}
            onChange={(value) => updateSetting('language', value)}
            placeholder="zh-CN"
          />
          <SettingInput
            label="脚本域名"
            description="生成安装命令时使用，留空则沿用当前域名"
            value={settings.script_domain || ''}
            onChange={(value) => updateSetting('script_domain', value)}
            placeholder={window.location.origin}
          />
        </div>
      </SettingCard>

      <SettingCard title="备份与恢复" defaultOpen>
        <Flex direction="column" gap="3">
          <Box
            style={{ border: '1px solid var(--amber-6)', background: 'var(--amber-2)', borderRadius: 8, padding: 12 }}
          >
            <Text size="2" weight="bold" color="amber">
              备份包含完整敏感配置，但文件会加密
            </Text>
            <Text size="1" color="gray" style={{ display: 'block', marginTop: 4 }}>
              备份会包含节点 token、AutoDiscovery Key、Telegram 凭据和通知配置，但导出的 JSON 只保存 AES-GCM
              密文。恢复时必须输入导出时设置的备份密码。
            </Text>
          </Box>
          <Text size="1" color="gray">
            导出内容包含服务器列表、系统设置、Ping
            任务、离线通知和负载通知；不包含管理员账户、审计日志和历史监控数据。恢复会覆盖对应配置，并清理不存在服务器的历史记录。
          </Text>
          <Flex gap="3" wrap="wrap" mt="2">
            <Action onClick={handleDownloadBackup} icon={<Download />} tone="normal">
              导出加密配置
            </Action>
            <div>
              <input
                type="file"
                id="backup-upload-site"
                accept=".json"
                style={{ display: 'none' }}
                onChange={handleUploadBackup}
              />
              <Action
                onClick={() => document.getElementById('backup-upload-site')?.click()}
                icon={<Upload />}
                tone="normal"
              >
                导入备份
              </Action>
            </div>
          </Flex>
        </Flex>
      </SettingCard>
    </Flex>
  );
}
