import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { GlassButton, GlassTabs } from '@/components/liquid-glass'
import { Checkbox } from '@/components/liquid-glass/controls/Checkbox'
import { RangeSlider } from '@/components/liquid-glass/controls/RangeSlider'
import { toast } from '@/components/liquid-glass/glass-toast'
import { Undo2, Send } from 'lucide-react'
import type { Settings } from '@/app/types'
import { request, useResource, ApiError } from '@/app/api'
import { Apply, Empty, Loading, State, soft, tabStyle } from '@/app/ui'
import { Choice, Entry, NumberEntry, Notice, must } from './fields'
import { useAccess } from './auth'

const endpoint = '/api/admin/settings'
const channelOptions = [
  'enable_ip_change_notification',
  'offline_notify_never_reported',
  'offline_confirm_rounds',
]
type Page = 'site' | 'collection' | 'channels'
const notifications = [
  ['none', '关闭'],
  ['telegram', 'Telegram'],
  ['email', '邮件'],
  ['webhook', 'Webhook'],
] as [string, string][]
const label: Record<Page, string> = { site: '站点信息', collection: '采样与保留', channels: '通知渠道' }
export function SettingsForm({ page }: { page: Page }) {
  const { value, error, refresh } = useResource<Settings>(endpoint)
  if (error) return <Empty title="未能读取完整设置" hint={error} error retry={refresh} />
  return value ? <Editor initial={value} key={page} page={page} /> : <Loading />
}
function Editor({ initial, page }: { initial: Settings; page: Page }) {
  const { write, draft: pending, sessionEnded } = useAccess()
  const [recovered] = useState(() => (pending.current?.page === page ? pending.current : null))
  const [original, replace] = useState(initial),
    [draft, change] = useState(() => ({ ...initial.values, ...recovered?.values })),
    [clear, clearKeys] = useState<string[]>([])
  const [conflict, setConflict] = useState(
      !!recovered &&
        recovered.revision !== initial.revision &&
        Object.entries(recovered.values).some(([name, value]) => initial.values[name] !== value),
    ),
    [omitted, setOmitted] = useState(!!recovered?.omitted),
    [section, choose] = useState('pace')
  const [busy, setBusy] = useState<'saving' | 'reloading' | null>(null)
  const [reloadFailed, setReloadFailed] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [saved, setSaved] = useState(0)
  const refresh = useRef<AbortController | null>(null)
  const base = useRef(conflict && recovered ? recovered.revision : initial.revision)
  useEffect(() => () => refresh.current?.abort(), [])
  const put = (key: string) => (v: string) => change((x) => ({ ...x, [key]: v }))
  const secret = (key: string) => Object.hasOwn(original.configured, key)
  const patch = Object.fromEntries(
    Object.entries(draft).filter(([k, value]) =>
      secret(k) ? value.trim() && !clear.includes(k) : original.values[k] !== value,
    ),
  )
  const dirty = Object.keys(patch).length > 0 || clear.length > 0
  useLayoutEffect(() => {
    // The server projects credentials separately. Never keep their inputs,
    // clear requests or the original settings object in the recovery buffer.
    const values = Object.fromEntries(
      Object.entries(patch).filter(([key]) => Object.hasOwn(original.values, key)),
    )
    pending.current =
      dirty || conflict || omitted
        ? {
            page,
            values,
            revision: base.current,
            omitted: omitted || clear.length > 0 || Object.keys(values).length !== Object.keys(patch).length,
          }
        : null
  })
  function accept(next: Settings) {
    base.current = next.revision
    replace(next)
    change(next.values)
    clearKeys([])
    setConflict(false)
    setOmitted(false)
    setReloadFailed(false)
    setSaveError('')
  }
  async function reload() {
    if (busy || refresh.current) return
    const controller = new AbortController()
    refresh.current = controller
    setBusy('reloading')
    setReloadFailed(false)
    try {
      const next = await request<Settings>(endpoint, { signal: controller.signal, onRevoked: sessionEnded })
      if (!controller.signal.aborted) accept(next)
    } catch {
      if (!controller.signal.aborted) setReloadFailed(true)
    } finally {
      refresh.current = null
      setBusy(null)
    }
  }
  async function save() {
    must(!busy && dirty && !conflict, '请重新读取设置')
    setSaveError('')
    setBusy('saving')
    try {
      const next = await write<Settings>(endpoint, 'PATCH', {
        revision: original.revision,
        values: patch,
        clear,
      })
      accept(next)
      setSaved((n) => n + 1)
    } catch (e) {
      if (e instanceof ApiError && e.code === 'settings_changed') setConflict(true)
      throw e
    } finally {
      setBusy(null)
    }
  }
  const text = (key: string, name: string, placeholder = '', max = 256) => {
    const saved = original.configured[key],
      revoke = clear.includes(key)
    return (
      <div className="settings-field" key={key}>
        <Entry
          label={name}
          type={secret(key) ? 'password' : 'text'}
          value={revoke ? '' : (draft[key] ?? '')}
          onText={put(key)}
          placeholder={revoke ? '保存时清除' : saved ? '已配置，留空保留' : placeholder}
          disabled={revoke}
          maxLength={max}
          autoComplete={secret(key) ? 'new-password' : 'off'}
          spellCheck={false}
        />
        {saved && (
          <Checkbox
            size="sm"
            label={'清除' + name}
            checked={revoke}
            onChange={(v) => {
              put(key)('')
              clearKeys((prev) => (v ? [...prev, key] : prev.filter((item) => item !== key)))
            }}
          />
        )}
      </div>
    )
  }
  const number = (key: string, title: string, min: number, max: number, hint?: string, unit = 1) => (
    <NumberEntry
      key={key}
      label={title}
      value={draft[key] === '' ? NaN : Number(draft[key]) / unit}
      min={min}
      max={max}
      change={(v) => put(key)(Number.isFinite(v) ? String(Math.round(v * unit)) : '')}
      hint={hint}
    />
  )
  const select = (key: string, title: string, opts: (string | [string, string])[]) => (
    <Choice label={title} value={draft[key]} onPick={put(key)} options={opts} />
  )
  const box = (key: string, name: string) => (
    <Checkbox label={name} checked={draft[key] === 'true'} onChange={(v) => put(key)(String(v))} />
  )
  const slider = (key: string, title: string, min: number, max: number) => (
    <RangeSlider
      label={title}
      min={min}
      max={max}
      step={1}
      value={Number(draft[key])}
      onChange={(v) => put(key)(String(v))}
      startIcon="none"
      endIcon="none"
    />
  )
  const method = draft.notification_method
  function form(): ReactNode {
    if (page === 'site')
      return (
        <div className="form-grid one">
          {text('site_title', '站点名称', '', 128)}
          {text('site_subtitle', '副标题', '可选', 128)}
          {text('site_description', '页面摘要', '用于浏览器和分享预览', 512)}
        </div>
      )
    if (page === 'collection')
      return (
        <>
          <div className="clip-x">
            <GlassTabs
              value={section}
              onValueChange={choose}
              aria-label="采样设置"
              {...tabStyle}
              options={[
                { value: 'pace', label: '上报' },
                { value: 'history', label: '历史' },
                { value: 'capacity', label: '容量' },
              ]}
            />
          </div>
          {section === 'pace' && (
            <div className="form-grid">
              {number('live_poll_active_interval_sec', '有人查看时（秒）', 3, 300)}
              {number('live_poll_idle_interval_sec', '无人查看时（秒）', 60, 3600)}
              {number('live_poll_active_max_duration_sec', '无操作后转为空闲（秒）', 60, 3600)}
              {number('ping_record_persist_interval_sec', '连通性采样间隔（秒）', 60, 3600)}
            </div>
          )}
          {section === 'history' && (
            <div className="form-grid">
              <div className="span">{box('record_enabled', '保留节点和连通性历史')}</div>
              {number('record_persist_interval_sec', '节点采样间隔（秒）', 3, 3600)}
              {number('audit_log_preserve_time', '审计保留（小时）', 24, 87600)}
              {slider('record_preserve_time', '节点与网站历史（小时）', 1, 72)}
              {slider('ping_record_preserve_time', '连通性历史（小时）', 1, 72)}
            </div>
          )}
          {section === 'capacity' && (
            <div className="form-grid">
              {number('record_high_watermark_bytes', '历史容量上限（MiB）', 16, 524288, undefined, 1048576)}
              {number('record_high_watermark_rows', '历史行数上限', 1000, 10000000)}
              <p className="muted span">
                达到任一上限后暂停保存节点和连通性样本，降至两项上限的 80% 后恢复。网站检查独立保留。
              </p>
            </div>
          )}
        </>
      )
    return (
      <>
        <div className="form-grid">
          <Choice
            label="发送方式"
            value={method}
            onPick={(v) => {
              if (v !== method) {
                const shared = Object.fromEntries(channelOptions.map((key) => [key, draft[key]]))
                change({ ...original.values, ...shared, notification_method: v })
                clearKeys([])
              }
            }}
            options={notifications}
          />
          <div className="align-field">
            <State
              tone={dirty ? 'info' : original.channelReady ? 'good' : 'mute'}
              label={
                dirty
                  ? '待保存'
                  : method === 'none'
                    ? '已关闭'
                    : original.channelReady
                      ? '已配置'
                      : '未完整配置'
              }
            />
          </div>
        </div>
        {method === 'telegram' && (
          <div className="form-grid">
            {text('telegram_bot_token', '机器人令牌')}
            {text('telegram_chat_id', '会话编号', '', 128)}
          </div>
        )}
        {method === 'email' && (
          <div className="form-grid">
            {text('email_smtp_host', 'SMTP 服务器', 'smtp.example.org', 253)}
            {number('email_smtp_port', '端口', 1, 65535)}
            {select('email_smtp_security', '传输保护', [
              ['starttls', 'STARTTLS'],
              ['tls', 'TLS'],
            ])}
            {select('email_smtp_auth_method', '认证方式', [
              ['login', 'LOGIN'],
              ['plain', 'PLAIN'],
            ])}
            {text('email_smtp_username', 'SMTP 账号', '', 255)}
            {text('email_smtp_password', 'SMTP 密码', '', 512)}
            {text('email_smtp_from_name', '发件名称', '', 128)}
            {text('email_smtp_from_address', '发件地址', '', 254)}
            {text('email_smtp_recipients', '收件人', '多个地址用逗号分隔', 4000)}
          </div>
        )}
        {method === 'webhook' && (
          <div className="form-grid">
            {text('webhook_url', '接收地址', 'https://', 2048)}
            {select('webhook_format', '消息格式', [
              ['generic', '通用'],
              ['slack', 'Slack'],
              ['discord', 'Discord'],
              ['feishu', '飞书'],
              ['dingtalk', '钉钉'],
              ['wecom', '企业微信'],
              ['custom', '自定义'],
            ])}
            {select('webhook_method', '请求方法', ['POST', 'GET'])}
            {text('webhook_content_type', '内容类型', '', 128)}
            {text('webhook_secret', '签名密钥', '可选', 512)}
            {number('webhook_retry_count', '尝试次数', 1, 3)}
            {text('webhook_username', '认证账号', '可选', 256)}
            {text('webhook_password', '认证密码', '可选', 512)}
            {text('webhook_headers_json', '请求头', 'JSON 对象', 4000)}
            {draft.webhook_format === 'custom' &&
              text('webhook_body_template', '请求模板', '可使用 {{message}}', 8000)}
          </div>
        )}
        {method !== 'none' && (
          <div className="form-grid">
            <div className="span">{box('enable_ip_change_notification', '节点地址变化时通知')}</div>
            {box('offline_notify_never_reported', '从未上报的节点也发送离线通知')}
            {number('offline_confirm_rounds', '离线确认轮数', 1, 10)}
          </div>
        )}
      </>
    )
  }
  return (
    <section className="sheet stack">
      <h1>{label[page]}</h1>
      {omitted && (
        <p className="muted" role="status">
          重新连接后，请重新填写凭据或重新选择要清除的项目。
        </p>
      )}
      <fieldset className="stack min-w-0" disabled={!!busy} inert={!!busy} aria-busy={!!busy}>
        {form()}
      </fieldset>
      {conflict && (
        <div className="error-line" role="alert">
          <span>
            {reloadFailed ? '重新载入失败，已保留草稿。' : '其他页面已经修改设置。重新载入会放弃当前草稿。'}
          </span>
          <GlassButton className={soft} material="tinted" disabled={!!busy} onClick={reload}>
            {busy === 'reloading' ? '载入中' : '重新载入'}
          </GlassButton>
        </div>
      )}
      {!conflict && saveError && dirty && (
        <p className="error-line" role="alert">
          {saveError}
        </p>
      )}
      <div className="form-actions">
        {page === 'channels' &&
          original.channelReady &&
          original.values.notification_method !== 'none' &&
          !dirty && (
            <Notice
              title="发送测试通知？"
              detail="收件人将收到一条真实的测试消息。"
              confirm="发送测试"
              action={async () => {
                await write('/api/admin/alerts/test', 'POST')
                toast.success('已发送测试消息')
              }}
            >
              <Send /> 测试渠道
            </Notice>
          )}
        {dirty && (
          <GlassButton
            material="tinted"
            className={soft}
            disabled={!!busy}
            icon={<Undo2 />}
            onClick={() => {
              change(original.values)
              clearKeys([])
              setOmitted(false)
            }}
          >
            还原草稿
          </GlassButton>
        )}
        {/* A successful save keeps its indication until the next edit. */}
        <Apply
          action={save}
          disabled={!dirty || conflict || !!busy}
          resetKey={dirty ? saved + 1 : saved}
          onFailure={setSaveError}
        >
          保存设置
        </Apply>
      </div>
      {page === 'site' && (
        <Link className="inline-target" to="/">
          查看公开页
        </Link>
      )}
    </section>
  )
}
