import React, { useCallback, useRef, useState } from 'react';
import { GlassTabs } from '@/components/liquid-glass';
import { Outlet, useNavigate, useLocation } from 'react-router-dom';
import { Flex, Text } from '@radix-ui/themes';
import { Globe, Settings } from 'lucide-react';
import { useApi } from '../../contexts/AuthContext';
import type { SettingsMap } from '../../utils/settingsDiff';

const settingsTabs = [
  { path: '/admin/settings', label: '站点设置', icon: <Globe size={16} /> },
  { path: '/admin/settings/general', label: '通用设置', icon: <Settings size={16} /> },
];

export interface SettingsLayoutOutletContext {
  invalidateSettings: () => void;
  setAction: (action: React.ReactNode) => void;
  settingsCache: Partial<Record<SettingsScope, SettingsMap>>;
  loadSettingsScope: (scope: SettingsScope) => Promise<SettingsMap>;
  setSettingsScope: (scope: SettingsScope, settings: SettingsMap) => void;
}

type SettingsScope = 'site' | 'general';

export default function SettingsLayout() {
  const apiFetch = useApi();
  const location = useLocation();
  const navigate = useNavigate();
  const [action, setAction] = useState<React.ReactNode>(null);
  const [settingsCache, setSettingsCacheState] = useState<Partial<Record<SettingsScope, SettingsMap>>>({});
  const settingsCacheRef = useRef(settingsCache);
  const settingsRequestsRef = useRef<Partial<Record<SettingsScope, Promise<SettingsMap>>>>({});

  const setSettingsScope = useCallback((scope: SettingsScope, settings: SettingsMap) => {
    settingsCacheRef.current = { ...settingsCacheRef.current, [scope]: settings };
    setSettingsCacheState(settingsCacheRef.current);
  }, []);

  const invalidateSettings = useCallback(() => {
    settingsCacheRef.current = {};
    settingsRequestsRef.current = {};
    setSettingsCacheState({});
  }, []);

  const loadSettingsScope = useCallback(
    (scope: SettingsScope): Promise<SettingsMap> => {
      const cached = settingsCacheRef.current[scope];
      if (cached) return Promise.resolve(cached);
      const pending = settingsRequestsRef.current[scope];
      if (pending) return pending;
      const request = apiFetch(`/admin/settings?scope=${scope}`)
        .then((data) => {
          if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('设置格式无效');
          const settings = data as SettingsMap;
          if (settingsRequestsRef.current[scope] === request) setSettingsScope(scope, settings);
          return settings;
        })
        .finally(() => {
          if (settingsRequestsRef.current[scope] === request) delete settingsRequestsRef.current[scope];
        });
      settingsRequestsRef.current[scope] = request;
      return request;
    },
    [apiFetch, setSettingsScope],
  );

  const isActive = (tab: (typeof settingsTabs)[0]) => {
    if (tab.path === '/admin/settings') {
      return location.pathname === '/admin/settings' || location.pathname === '/admin/settings/site';
    }
    return location.pathname === tab.path || location.pathname.startsWith(`${tab.path}/`);
  };

  return (
    <div className="admin-settings-page">
      <Flex className="admin-parent-title-row" justify="between" align="center" mb="3">
        <Flex align="center" gap="2">
          <Settings size={20} />
          <Text size="5" weight="bold">
            系统设置
          </Text>
        </Flex>
        {action && <div className="sig-page-action">{action}</div>}
      </Flex>

      <Flex className="admin-subnav-action-row" justify="between" align="center" wrap="wrap" gap="3" mb="3">
        <GlassTabs
          aria-label="设置分类"
          value={settingsTabs.find(isActive)?.path ?? settingsTabs[0].path}
          onValueChange={(v) => navigate(v)}
          options={settingsTabs.map((t) => ({ value: t.path, label: t.label, icon: t.icon }))}
        />
      </Flex>

      <Outlet context={{ setAction, invalidateSettings, settingsCache, loadSettingsScope, setSettingsScope }} />
    </div>
  );
}
