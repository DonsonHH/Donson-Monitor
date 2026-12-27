import { createContext, useContext, useState, useEffect, useCallback, useRef, ReactNode } from 'react';
import { getSessionStorageItem, removeSessionStorageItem, setSessionStorageItem } from '../utils/browserStorage';
import { API_BASE, CSRF_COOKIE_NAME, buildApiRequest, readCookie } from '../utils/api';
import {
  parseLoginResponse,
  requestMfaStepUp,
  runWithMfaStepUpRetry,
  type LoginResult,
  type MfaMethod,
} from '../utils/mfa';
import { normalizeAuthUser, shouldCheckAdminSessionOnLoad, shouldClearAuthForStatus, type User } from './auth-state';

import { broadcastCrossTab, subscribeCrossTab } from '../utils/crossTabEvents';
import { clearCachedPublicBootstrap } from '../utils/publicBootstrap';
const SESSION_ENDED = 'cf-monitor:session-ended';

interface AuthContextType {
  user: User | null;
  login: (username: string, password: string) => Promise<LoginResult>;
  completeMfaLogin: (challenge: string, method: MfaMethod, code: string) => Promise<LoginResult>;
  logout: () => Promise<boolean>;
  clearAuth: () => void;
  updateUser: (nextUser: Partial<User>) => void;
  isAuthenticated: boolean;
  authLoading: boolean;
}

const AuthContext = createContext<AuthContextType>({
  user: null,
  login: async () => ({ kind: 'error', error: '登录不可用' }),
  completeMfaLogin: async () => ({ kind: 'error', error: '登录不可用' }),
  logout: async () => false,
  clearAuth: () => {},
  updateUser: () => {},
  isAuthenticated: false,
  authLoading: true,
});

const AUTH_USER_STORAGE_KEY = 'cf_monitor_user';

async function readJson(res: Response) {
  return res.json().catch(() => ({}));
}

function readStoredUser(): User | null {
  try {
    const raw = getSessionStorageItem(AUTH_USER_STORAGE_KEY);
    return raw ? normalizeAuthUser(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

function writeStoredUser(user: User): void {
  setSessionStorageItem(AUTH_USER_STORAGE_KEY, JSON.stringify(user));
}

function clearStoredUser(): void {
  removeSessionStorageItem(AUTH_USER_STORAGE_KEY);
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const initialUser = readStoredUser();
  const [user, setUser] = useState<User | null>(initialUser);
  const [authLoading, setAuthLoading] = useState(true);

  const pending = useRef<AbortController | null>(null);
  const clearAuth = useCallback(() => {
    pending.current?.abort();
    pending.current = null;
    clearStoredUser();
    clearCachedPublicBootstrap();
    setUser(null);
    setAuthLoading(false);
  }, []);

  useEffect(() => {
    const unsubscribe = subscribeCrossTab(SESSION_ENDED, clearAuth);
    async function checkSession(initial = false) {
      if (pending.current || (!initial && !readStoredUser())) return;
      const request = new AbortController();
      pending.current = request;
      try {
        const response = await fetch(`${API_BASE}/me`, {
          credentials: 'same-origin',
          cache: 'no-store',
          signal: request.signal,
        });
        const next = normalizeAuthUser(await readJson(response));
        if (request.signal.aborted) return;
        if (!response.ok || !next) {
          if (initial || shouldClearAuthForStatus(response.status) || response.ok) clearAuth();
          return;
        }
        writeStoredUser(next);
        setUser((current) => (current?.uuid === next.uuid && current.username === next.username ? current : next));
      } catch {
        if (initial && !request.signal.aborted) clearAuth();
      } finally {
        if (pending.current === request) {
          pending.current = null;
          setAuthLoading(false);
        }
      }
    }
    if (shouldCheckAdminSessionOnLoad(window.location.pathname)) void checkSession(true);
    else setAuthLoading(false);
    const visible = () => {
      if (document.visibilityState === 'visible') void checkSession();
    };
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) visible();
    };
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('pageshow', restored);
    return () => {
      pending.current?.abort();
      pending.current = null;
      unsubscribe();
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener('pageshow', restored);
    };
  }, [clearAuth]);

  const finishLogin = useCallback((result: LoginResult): LoginResult => {
    if (result.kind !== 'success') return result;
    const nextUser = normalizeAuthUser(result.user);
    if (!nextUser) return { kind: 'error', error: '登录响应无效' };
    pending.current?.abort();
    pending.current = null;
    setAuthLoading(false);
    writeStoredUser(nextUser);
    setUser(nextUser);
    return { kind: 'success', user: nextUser };
  }, []);

  const login = useCallback(
    async (username: string, password: string): Promise<LoginResult> => {
      try {
        const res = await fetch(`${API_BASE}/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ username, password }),
        });
        return finishLogin(parseLoginResponse(res.status, await readJson(res)));
      } catch {
        return { kind: 'error', error: '网络错误' };
      }
    },
    [finishLogin],
  );

  const completeMfaLogin = useCallback(
    async (challenge: string, method: MfaMethod, code: string): Promise<LoginResult> => {
      try {
        const res = await fetch(`${API_BASE}/login/mfa`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ challenge, method, code }),
        });
        return finishLogin(parseLoginResponse(res.status, await readJson(res)));
      } catch {
        return { kind: 'error', error: '网络错误' };
      }
    },
    [finishLogin],
  );

  const logout = useCallback(async () => {
    const headers = new Headers();
    const csrfToken = readCookie(CSRF_COOKIE_NAME);
    if (csrfToken) {
      headers.set('X-CSRF-Token', csrfToken);
    }
    const result = await fetch(`${API_BASE}/logout`, {
      method: 'POST',
      credentials: 'same-origin',
      headers,
    }).catch(() => null);
    if (!result || (!result.ok && result.status !== 401)) return false;
    broadcastCrossTab(SESSION_ENDED);
    return true;
  }, []);

  const updateUser = useCallback((nextUser: Partial<User>) => {
    setUser((current) => {
      if (!current) return current;
      const updated = { ...current, ...nextUser };
      writeStoredUser(updated);
      return updated;
    });
  }, []);

  return (
    <AuthContext.Provider
      value={{
        user,
        login,
        completeMfaLogin,
        logout,
        clearAuth,
        updateUser,
        isAuthenticated: !!user,
        authLoading,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}

export function useApi() {
  const { clearAuth } = useAuth();

  const apiFetch = useCallback(
    async (path: string, options: RequestInit = {}) => {
      const res = await runWithMfaStepUpRetry(async () => {
        const { url, init } = buildApiRequest(path, options);
        return fetch(url, init);
      }, requestMfaStepUp);
      const data = await readJson(res);

      if (!res.ok) {
        if (shouldClearAuthForStatus(res.status)) {
          clearAuth();
        }
        const details = Array.isArray(data.details) ? `: ${data.details.join('；')}` : '';
        throw new Error(data.error ? `${data.error}${details}` : `HTTP ${res.status}`);
      }

      return data;
    },
    [clearAuth],
  );

  return apiFetch;
}
