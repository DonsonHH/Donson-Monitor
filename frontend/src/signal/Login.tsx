import { useRef, useState } from 'react'
import { Navigate, Link, useNavigate, useLocation } from 'react-router-dom'
import { ArrowLeft, UserRound, KeyRound, LockKeyhole, ShieldCheck } from 'lucide-react'
import { GlassActionButton, GlassButton } from '@/components/liquid-glass'
import { GlassInput } from '@/components/liquid-glass/glass-input'
import { Field, FieldLabel } from '@ui-sdk/react/field'
import { useAuth } from '../contexts/AuthContext'
import type { MfaMethod } from '../utils/mfa'
import { Logo, usePreview } from './Shell'
export default function Login() {
  const { login, completeMfaLogin, isAuthenticated } = useAuth()
  const [challenge, setChallenge] = useState(''),
    [method, setMethod] = useState<MfaMethod>('totp'),
    [code, setCode] = useState('')
  const [methods, setMethods] = useState<MfaMethod[]>([])
  const [username, setUsername] = useState(''),
    [password, setPassword] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false)
  const form = useRef<HTMLFormElement>(null)
  const preview = usePreview(),
    navigate = useNavigate(),
    location = useLocation()
  const from = location.state?.from
  const next = typeof from === 'string' && /^\/admin(?:\/|$)/.test(from) ? from : '/admin'
  if (isAuthenticated && !busy) return <Navigate replace to={next} />
  async function authenticate() {
    if (busy || !form.current?.reportValidity()) throw Error('validation')
    setBusy(true)
    setError('')
    const result = challenge ? await completeMfaLogin(challenge, method, code) : await login(username, password)
    if (result.kind === 'success') return
    setBusy(false)
    if (result.kind === 'mfa_required') {
      setChallenge(result.challenge)
      setPassword('')
      setMethods(result.methods)
      setMethod(result.methods[0] || 'totp')
      throw Error('mfa')
    }
    setError(result.error)
    throw Error('denied')
  }
  async function demo() {
    setBusy(true)
    try {
      const res = await fetch('/api/preview', { method: 'POST', headers: { 'X-Preview': 'local' } })
      if (!res.ok) throw Error()
      window.location.assign('/admin')
    } catch {
      setError('演示登录失败，请稍后再试')
      setBusy(false)
    }
  }

  return (
    <main className="sig sig-login">
      <form
        ref={form}
        onSubmit={(e) => {
          e.preventDefault()
          if (!busy) form.current?.querySelector<HTMLButtonElement>('[data-login]')?.click()
        }}
      >
        <Logo />
        <h1>{challenge ? '验证身份' : '管理登录'}</h1>
        {challenge ? (
          <>
            <Field name="code" className="grid gap-2">
              <FieldLabel>{method === 'totp' ? '动态验证码' : '恢复码'}</FieldLabel>
              <GlassInput
                size="lg"
                className="w-full"
                autoFocus
                autoComplete="one-time-code"
                start={<ShieldCheck />}
                value={code}
                onValueChange={setCode}
                required
                clearLabel="清空验证码"
              />
            </Field>
            <GlassButton
              type="button"
              disabled={busy}
              onClick={() => {
                setChallenge('')
                setMethods([])
                setCode('')
                setError('')
                setPassword('')
              }}
            >
              返回密码登录
            </GlassButton>
            {methods.length > 1 && (
              <GlassButton
                type="button"
                disabled={busy}
                onClick={() => {
                  setMethod(method === 'totp' ? 'recovery_code' : 'totp')
                  setCode('')
                  setError('')
                }}
              >
                使用{method === 'totp' ? '恢复码' : '动态验证码'}
              </GlassButton>
            )}
          </>
        ) : (
          <>
            <Field name="username" className="grid gap-2">
              <FieldLabel>用户名</FieldLabel>
              <GlassInput
                size="lg"
                className="w-full"
                autoComplete="username"
                start={<UserRound />}
                value={username}
                onValueChange={setUsername}
                required
                clearLabel="清空用户名"
              />
            </Field>
            <Field name="password" className="grid gap-2">
              <FieldLabel>密码</FieldLabel>
              <GlassInput
                className="w-full"
                size="lg"
                autoComplete="current-password"
                start={<LockKeyhole />}
                type="password"
                clearable={false}
                value={password}
                onValueChange={setPassword}
                required
              />
            </Field>
          </>
        )}
        {error && (
          <div role="alert" className="sig-alert">
            {error}
          </div>
        )}
        <button hidden type="submit" tabIndex={-1} aria-hidden="true" />
        <div className="sig-login-actions">
          <GlassActionButton
            data-login=""
            type="button"
            resetKey={challenge}
            size="lg"
            material="tinted"
            className="bg-blue-700 text-white"
            onAction={authenticate}
            pendingLabel="正在验证"
            successLabel="已登录"
            sweep={{
              change: () => navigate(next, { replace: true }),
              colors: ['#163690', '#2058bf', '#56b9ec', '#e0f7ff'],
            }}
          >
            {challenge ? '验证并登录' : '登录'}
          </GlassActionButton>
          {preview && (
            <GlassButton type="button" size="lg" disabled={busy} icon={<KeyRound />} onClick={demo}>
              进入演示后台
            </GlassButton>
          )}
        </div>
        <div className="sig-login-return">
          <GlassButton asChild iconPosition="start" icon={<ArrowLeft />}>
            <Link to="/">返回概览</Link>
          </GlassButton>
        </div>
      </form>
    </main>
  )
}
