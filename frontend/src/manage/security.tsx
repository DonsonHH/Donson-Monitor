import { useEffect, useState } from 'react'
import { GlassButton, GlassTabs } from '@/components/liquid-glass'
import {
  GlassAccordion,
  GlassAccordionContent,
  GlassAccordionItem,
  GlassAccordionTrigger,
} from '@/components/liquid-glass/glass-accordion'
import { toast } from '@/components/liquid-glass/glass-toast'
import { Apply, CopyText, ErrorLine, Rows, Section, State, mainButton, soft } from '@/app/ui'
import type { Session } from '@/app/types'
import { Entry, Notice, must } from './fields'
import { Secret } from './common'
import { useAccess } from './auth'
const endpoint = '/api/admin/account'
type Setup = { secret: string; uri: string; setup_token: string }
type Recovery = Session & { recoveryCodes: string[] }
function Profile() {
  const { session, write, commit } = useAccess()
  const [username, setName] = useState(session.username),
    [password, old] = useState(''),
    [newPassword, change] = useState(''),
    [again, repeat] = useState('')
  const dirty = username !== session.username || !!newPassword
  async function update() {
    must(password && username.trim(), '请填写账号和当前密码')
    must(!newPassword || [...newPassword].length >= 12, '新密码至少需要 12 个字符')
    must(again === newPassword, '两次输入的新密码不一致')
    const account = await write<Session>(endpoint, 'POST', {
      password,
      ...(username !== session.username ? { username } : {}),
      ...(newPassword ? { newPassword } : {}),
    })
    old('')
    change('')
    repeat('')
    setName(account.username)
    commit(account)
    toast.success('账号已更新，其他设备已退出')
  }
  return (
    <section className="sheet stack">
      <h1>登录与密码</h1>
      <div className="form-grid">
        <Entry
          label="账号"
          value={username}
          onText={setName}
          name="username"
          autoComplete="username"
          required
        />
        <Entry
          label="当前密码"
          value={password}
          onText={old}
          name="password"
          type="password"
          autoComplete="current-password"
          required
        />
        <Entry
          label="新密码"
          type="password"
          value={newPassword}
          onText={change}
          autoComplete="new-password"
          placeholder="留空保留原密码"
          maxLength={512}
        />
        <Entry
          label="再次输入新密码"
          type="password"
          value={again}
          onText={repeat}
          autoComplete="new-password"
          maxLength={512}
        />
      </div>
      <div className="form-actions">
        <Apply action={update} disabled={!password || !dirty}>
          更新账号
        </Apply>
      </div>
    </section>
  )
}
function Authenticator() {
  const { session, write, commit } = useAccess()
  const [password, change] = useState(''),
    [setup, prepare] = useState<Setup>(),
    [image, show] = useState(''),
    [code, fill] = useState(''),
    [codes, keep] = useState<string[]>([])
  useEffect(() => {
    let current = true
    if (setup)
      void import('qrcode')
        .then(({ default: qr }) => qr.toDataURL(setup.uri, { margin: 2, width: 224 }))
        .then((src) => {
          if (current) show(src)
        })
        .catch(() => {
          if (current) show('')
        })
    return () => {
      current = false
      show('')
    }
  }, [setup])
  function reveal({ recoveryCodes, ...user }: Recovery) {
    keep(recoveryCodes)
    commit(user)
    prepare(undefined)
    fill('')
    change('')
  }
  async function pair() {
    must(password, '请填写当前密码')
    const result = await write<Setup>(endpoint + '/mfa/setup', 'POST', { password })
    change('')
    prepare(result)
  }
  async function enable() {
    must(/^\d{6}$/.test(code), '请输入六位动态验证码')
    reveal(await write<Recovery>(endpoint + '/mfa/enable', 'POST', { setup_token: setup?.setup_token, code }))
  }
  if (codes.length)
    return (
      <section className="sheet stack">
        <h1>保存一次性恢复码</h1>
        <p className="muted">每个恢复码只能使用一次。离开这里后无法再次查看。</p>
        <Secret
          title="恢复码"
          value={codes.join('\n')}
          after={<CopyText name="复制恢复码" value={codes.join('\n')} />}
        />
        <div>
          <GlassButton className={mainButton} material="tinted" onClick={() => keep([])}>
            已妥善保存
          </GlassButton>
        </div>
      </section>
    )
  return (
    <section className="sheet stack">
      <div className="section-title">
        <h1>双重验证</h1>
        <State label={session.mfa ? '已开启' : '未开启'} tone={session.mfa ? 'good' : 'mute'} />
      </div>
      {session.mfa ? (
        <>
          <Rows rows={[['可用恢复码', String(session.recoveryRemaining)]]} />
          {!session.recoveryRemaining && <ErrorLine message="恢复码已用完，请生成新的一组。" />}
          <div className="inline-actions">
            <Notice
              title="生成新恢复码？"
              detail="旧恢复码将全部作废，其他设备会退出登录。"
              confirm="更新恢复码"
              action={async () => reveal(await write<Recovery>(endpoint + '/mfa/recovery-codes', 'POST'))}
            />
            <Notice
              title="关闭双重验证？"
              detail="登录将只需密码，原验证器与恢复码将失效。"
              confirm="关闭双重验证"
              action={async () => {
                commit(await write<Session>(endpoint + '/mfa/disable', 'POST'))
                toast.success('双重验证已关闭')
              }}
            />
          </div>
        </>
      ) : setup ? (
        <>
          <div className="pairing">
            {image && <img alt="验证器绑定二维码" width="188" height="188" src={image} />}
            <div className="stack">
              <Secret
                title="手动输入绑定密钥"
                value={setup.secret}
                after={<CopyText name="复制绑定密钥" value={setup.secret} />}
              />
              <Entry
                label="六位动态验证码"
                autoComplete="one-time-code"
                inputMode="numeric"
                maxLength={6}
                value={code}
                onText={fill}
              />
            </div>
          </div>
          <div className="form-actions">
            <GlassButton
              material="tinted"
              className={soft}
              onClick={() => {
                prepare(undefined)
                fill('')
              }}
            >
              取消
            </GlassButton>
            <Apply action={enable} pending="验证中" success="已启用">
              启用验证
            </Apply>
          </div>
        </>
      ) : (
        <>
          <Entry
            label="当前密码"
            value={password}
            onText={change}
            type="password"
            autoComplete="current-password"
          />
          <div className="form-actions">
            <Apply action={pair} pending="准备中" success="已生成" disabled={!password}>
              绑定验证器
            </Apply>
          </div>
        </>
      )}
    </section>
  )
}
function Devices() {
  const { session, write, commit, logout } = useAccess()
  return (
    <Section title="登录设备">
      <div className="stack">
        <Rows
          rows={[
            ['当前账号', session.username],
            ['本次登录有效至', new Date(session.expiresAt).toLocaleString('zh-CN')],
          ]}
        />
        <div className="inline-actions">
          <GlassButton material="tinted" className={soft} onClick={() => void logout()}>
            退出当前设备
          </GlassButton>
          <Notice
            title="退出其他设备？"
            detail="本设备将继续登录，其他设备需要重新验证身份。"
            confirm="退出其他设备"
            action={async () => {
              commit(await write<Session>(endpoint + '/revoke', 'POST'))
              toast.success('其他设备已退出')
            }}
          />
        </div>
      </div>
    </Section>
  )
}
export default function Security() {
  const [part, set] = useState('profile')
  return (
    <div className="stack">
      <div className="clip-x">
        <GlassTabs
          aria-label="安全设置"
          value={part}
          onValueChange={set}
          className="bg-white dark:bg-slate-800"
          options={[
            { value: 'profile', label: '账号' },
            { value: 'mfa', label: '双重验证' },
            { value: 'devices', label: '设备' },
          ]}
        />
      </div>
      {part === 'profile' ? <Profile /> : part === 'mfa' ? <Authenticator /> : <Devices />}
      {part === 'mfa' && (
        <GlassAccordion variant="tiles">
          <GlassAccordionItem value="recovery">
            <GlassAccordionTrigger>更换手机前要准备什么？</GlassAccordionTrigger>
            <GlassAccordionContent>
              先保存可用的恢复码。迁移验证器后用新设备确认可以登录，再移除旧设备上的记录。
            </GlassAccordionContent>
          </GlassAccordionItem>
          <GlassAccordionItem value="lost">
            <GlassAccordionTrigger>收不到动态验证码？</GlassAccordionTrigger>
            <GlassAccordionContent>
              检查验证器的设备时间。验证器不可用时，在登录页输入一枚尚未用过的恢复码。
            </GlassAccordionContent>
          </GlassAccordionItem>
        </GlassAccordion>
      )}
    </div>
  )
}
