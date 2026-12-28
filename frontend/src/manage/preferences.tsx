import { useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { GlassButton, GlassTabs } from '@/components/liquid-glass'
import { Checkbox } from '@/components/liquid-glass/controls/Checkbox'
import { RangeSlider } from '@/components/liquid-glass/controls/RangeSlider'
import { toast } from '@/components/liquid-glass/glass-toast'
import { Undo2, Send } from 'lucide-react'
import type { Settings } from '@/app/types'
import { useResource, ApiError } from '@/app/api'
import { Apply, Empty, Loading, State, soft } from '@/app/ui'
import { Choice, Entry, NumberEntry, Notice, must } from './fields'
import { useAccess } from './auth'

const endpoint = '/api/admin/settings'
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
  return value ? (
    <Editor initial={value} key={value.revision + page} page={page} reload={refresh} />
  ) : (
    <Loading />
  )
}
function Editor({ initial, page, reload }: { initial: Settings; page: Page; reload: () => void }) {
  const [original, replace] = useState(initial),
    [draft, change] = useState(initial.values),
    [clear, clearKeys] = useState<string[]>([])
  const [conflict, setConflict] = useState(false),
    [section, choose] = useState('pace')
  const { write } = useAccess()
  const put = (key: string) => (v: string) => change((x) => ({ ...x, [key]: v }))
  const secret = (key: string) => Object.hasOwn(original.configured, key)
  const patch = Object.fromEntries(
    Object.entries(draft).filter(([k, value]) =>
      secret(k) ? value.trim() && !clear.includes(k) : original.values[k] !== value,
    ),
  )
  const dirty = Object.keys(patch).length > 0 || clear.length > 0
  async function save() {
    must(!conflict, '请重新读取设置')
    try {
      const next = await write<Settings>(endpoint, 'PATCH', {
        revision: original.revision,
        values: patch,
        clear,
      })
      replace(next)
      change(next.values)
      clearKeys([])
      toast.success('已保存' + label[page])
    } catch (e) {
      if (e instanceof ApiError && e.code === 'settings_changed') setConflict(true)
      throw e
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
              className="bg-slate-100 dark:bg-slate-800"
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
                change({ ...original.values, notification_method: v })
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
      {form()}
      {conflict && (
        <div className="error-line">
          <span>其他页面已经修改设置。重新载入会放弃当前草稿。</span>
          <GlassButton className={soft} material="tinted" onClick={reload}>
            重新载入
          </GlassButton>
        </div>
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
            icon={<Undo2 />}
            onClick={() => {
              change(original.values)
              clearKeys([])
            }}
          >
            还原草稿
          </GlassButton>
        )}
        <Apply action={save} disabled={!dirty || conflict}>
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
