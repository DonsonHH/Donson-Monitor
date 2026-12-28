import { createContext, useContext, useState, useEffect, useRef, useCallback, type ReactNode } from 'react'
import { useLocation, useNavigate, Link } from 'react-router-dom'
import { GlassActionButton, GlassButton } from '@/components/liquid-glass'
import {
  GlassDialog,
  GlassDialogClose,
  GlassDialogContent,
  GlassDialogTitle,
  GlassDialogFooter,
} from '@/components/liquid-glass/glass-dialog'
import { toast } from '@/components/liquid-glass/glass-toast'
import { ArrowLeft } from 'lucide-react'
import { ApiError, request, describe } from '@/app/api'
import { Loading, ErrorLine, Empty, mainButton, soft } from '@/app/ui'
import { Appearance, Brand, Scene } from '@/app/shell'
import { Entry, must, useSubmit } from './fields'
import type { Account, Session } from '@/app/types'

type Write = <T>(path: string, method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', data?: unknown) => Promise<T>
type Access = { session: Session; commit: (s: Session) => void; write: Write; logout: () => Promise<void> }
const Gate = createContext<Access | null>(null)
export const useAccess = () => useContext(Gate)!
const cancelled = () => new DOMException('操作已取消', 'AbortError')
function Login({ finish }: { finish: (s: Session) => void }) {
  useEffect(() => {
    document.title = '管理员登录 · Donson Monitor'
  }, [])
  const [name, setName] = useState(''),
    [password, setPassword] = useState(''),
    [challenge, setChallenge] = useState(''),
    [code, setCode] = useState(''),
    [error, setError] = useState('')
  const { wrap, submit } = useSubmit()
  const next = useRef<Session | { mfa_required: true; challenge: string } | null>(null)
  async function login() {
    setError('')
    if (challenge) must(code.trim(), '请填写验证码或恢复码')
    else must(name.trim() && password, '请填写账号与密码')
    next.current = await request(challenge ? '/api/login/mfa' : '/api/login', {
      method: 'POST',
      data: challenge ? { challenge, code: code.trim() } : { username: name.trim(), password },
    })
  }
  function complete() {
    if (!next.current) return
    if ('mfa_required' in next.current) {
      setChallenge(next.current.challenge)
      setPassword('')
      setCode('')
    } else finish(next.current)
  }
  return (
    <main className="login-scene">
      <Scene />
      <div className="wrap toolbar">
        <Brand />
        <div className="actions">
          <Appearance />
          <GlassButton asChild iconPosition="start" icon={<ArrowLeft />}>
            <Link to="/">总览</Link>
          </GlassButton>
        </div>
      </div>
      <div className="login-body wrap">
        <form
          className="sheet login-form"
          onSubmit={(e) => {
            e.preventDefault()
            submit()
          }}
        >
          <h1>{challenge ? '双重验证' : '管理员登录'}</h1>
          {challenge ? (
            <Entry
              label="验证码或恢复码"
              name="code"
              value={code}
              onText={setCode}
              autoComplete="one-time-code"
              maxLength={64}
              required
              autoFocus
            />
          ) : (
            <>
              <Entry
                label="账号"
                name="username"
                value={name}
                onText={setName}
                autoComplete="username"
                autoCapitalize="none"
                required
                maxLength={64}
              />
              <Entry
                label="密码"
                type="password"
                name="password"
                value={password}
                onText={setPassword}
                autoComplete="current-password"
                required
                maxLength={512}
              />
            </>
          )}
          <ErrorLine message={error} />
          <div className="inline-actions login-actions">
            {challenge && (
              <GlassButton
                className={soft}
                material="tinted"
                size="lg"
                onClick={() => {
                  setChallenge('')
                  setError('')
                  setCode('')
                }}
              >
                返回
              </GlassButton>
            )}
            <div ref={wrap}>
              <GlassActionButton
                size="lg"
                className={mainButton}
                material="tinted"
                onAction={login}
                pendingLabel="验证中"
                successLabel="已验证"
                resetKey={challenge}
                onActionError={(e) => {
                  setError(describe(e))
                  if (e instanceof ApiError && e.code === 'challenge_expired') setChallenge('')
                }}
                sweep={{
                  change: complete,
                  from: 'bottom',
                  colors: ['#0b3073', '#226be2', '#61c1e8', '#e3efff'],
                }}
              >
                {challenge ? '验证' : '登录'}
              </GlassActionButton>
            </div>
          </div>
          <button type="submit" tabIndex={-1} hidden aria-hidden>
            提交
          </button>
        </form>
      </div>
    </main>
  )
}
type Pending = { resolve: (s: Session) => void; reject: (error: Error) => void; key: string }
function Verify({
  session,
  finish,
  close,
}: {
  session: Session
  finish: (s: Session) => void
  close: () => void
}) {
  const [password, setPassword] = useState(''),
    [code, setCode] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false)
  async function check() {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const account = await request<Session>('/api/admin/account/verify', {
        method: 'POST',
        csrf: session.csrf,
        data: { password, code },
      })
      finish(account)
    } catch (e) {
      setError(describe(e))
      if (e instanceof ApiError && e.code === 'unauthorized') window.dispatchEvent(new Event('session-check'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <GlassDialog
      open
      onOpenChange={(v) => {
        if (!v && !busy) close()
      }}
    >
      <GlassDialogContent>
        <GlassDialogTitle>确认身份</GlassDialogTitle>
        <div className="min-h-0 overflow-y-auto">
          <form
            className="form-grid one"
            onSubmit={(e) => {
              e.preventDefault()
              void check()
            }}
          >
            <Entry
              label="当前密码"
              autoComplete="current-password"
              type="password"
              value={password}
              onText={setPassword}
              required
            />
            {session.mfa && (
              <Entry
                label="验证码或恢复码"
                autoComplete="one-time-code"
                value={code}
                onText={setCode}
                required
              />
            )}
            <ErrorLine message={error} />
            <button type="submit" hidden tabIndex={-1}>
              验证
            </button>
          </form>
        </div>
        <GlassDialogFooter>
          <GlassDialogClose disabled={busy}>取消</GlassDialogClose>
          <GlassDialogClose
            disabled={!password || busy || (session.mfa && !code)}
            variant="solid"
            onClick={(e) => {
              e.preventDefault()
              void check()
            }}
          >
            {busy ? '验证中' : '验证'}
          </GlassDialogClose>
        </GlassDialogFooter>
      </GlassDialogContent>
    </GlassDialog>
  )
}
export function AuthGate({ children }: { children: ReactNode }) {
  const [account, setAccount] = useState<Account | null>(null),
    [error, setError] = useState(''),
    [question, prompt] = useState<Pending | null>(null)
  const location = useLocation(),
    go = useNavigate(),
    channel = useRef<BroadcastChannel | null>(null),
    generation = useRef(0),
    pending = useRef<Pending | null>(null),
    current = useRef<Account | null>(null)
  const route = location.pathname + location.search
  const set = useCallback((next: Account | null) => {
    current.current = next
    setAccount(next)
  }, [])
  const dismiss = useCallback(() => {
    pending.current?.reject(cancelled())
    pending.current = null
    prompt(null)
  }, [])
  const sync = useCallback(
    async (mask = false) => {
      const rev = ++generation.current
      if (mask) {
        dismiss()
        set(null)
      }
      if (document.hidden) return
      try {
        const state = await request<Account>('/api/session', { timeout: 8000 })
        if (rev === generation.current) {
          setError('')
          if (!state.authenticated) dismiss()
          set(state)
        }
      } catch (e) {
        if (rev === generation.current) {
          dismiss()
          set(null)
          setError(describe(e))
        }
      }
    },
    [dismiss, set],
  )
  useEffect(() => {
    const events = typeof BroadcastChannel === 'function' ? new BroadcastChannel('monitor-session') : null
    channel.current = events
    const check = () => void sync(),
      other = () => void sync(true),
      visible = () => {
        if (!document.hidden) check()
      }
    const page = (e: PageTransitionEvent) => {
      if (e.persisted) other()
    }
    void sync(true)
    if (events) events.onmessage = other
    document.addEventListener('visibilitychange', visible)
    window.addEventListener('pageshow', page)
    window.addEventListener('session-check', check)
    const timer = setInterval(() => {
      if (!document.hidden && current.current?.authenticated) check()
    }, 60000)
    return () => {
      ++generation.current
      clearInterval(timer)
      pending.current?.reject(cancelled())
      events?.close()
      channel.current = null
      current.current = null
      window.removeEventListener('pageshow', page)
      document.removeEventListener('visibilitychange', visible)
      window.removeEventListener('session-check', check)
    }
  }, [sync])
  useEffect(() => {
    if (question && question.key !== route) dismiss()
  }, [route, question, dismiss])
  function commit(next: Session) {
    ++generation.current
    set(next)
    channel.current?.postMessage('change')
  }
  async function logout() {
    if (!account?.authenticated) return
    try {
      await request('/api/logout', { method: 'POST', csrf: account.csrf, data: {} })
      ++generation.current
      dismiss()
      set({ authenticated: false })
      channel.current?.postMessage('change')
      go('/', { replace: true })
    } catch (e) {
      toast.error(describe(e))
      void sync()
    }
  }
  const write: Write = async <T,>(path: string, method: string, data: unknown = {}) => {
    if (!current.current?.authenticated) throw cancelled()
    const csrf = current.current.csrf
    const run = (token: string) => request<T>(path, { method, data, csrf: token, timeout: 40000 })
    try {
      return await run(csrf)
    } catch (e) {
      if (!(e instanceof ApiError)) throw e
      if (e.code === 'unauthorized' || e.code === 'csrf_invalid') void sync(true)
      if (
        e.code !== 'step_up_required' ||
        pending.current ||
        !current.current?.authenticated ||
        current.current.csrf !== csrf
      )
        throw e
      const next = await new Promise<Session>((resolve, reject) => {
        pending.current = { resolve, reject, key: route }
        prompt(pending.current)
      })
      if (current.current?.csrf !== next.csrf || window.location.pathname + window.location.search !== route)
        throw cancelled()
      return run(next.csrf)
    }
  }
  if (!account)
    return error ? (
      <Empty error title={error} retry={() => void sync(true)} />
    ) : (
      <Loading>正在确认登录状态…</Loading>
    )
  if (!account.authenticated)
    return (
      <Login
        finish={(s) => {
          commit(s)
          if (location.pathname === '/admin/login') go('/admin', { replace: true })
        }}
      />
    )
  return (
    <Gate.Provider value={{ session: account, commit, write, logout }}>
      {children}
      {question && (
        <Verify
          session={account}
          close={dismiss}
          finish={(s) => {
            if (pending.current !== question) return
            set(s)
            pending.current = null
            prompt(null)
            question.resolve(s)
          }}
        />
      )}
    </Gate.Provider>
  )
}
