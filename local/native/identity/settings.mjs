import { configured, populated, defaultOfflineRounds } from '../channel.mjs'
import { collectionLimits } from '../collection.mjs'
import { transaction } from '../transaction.mjs'
import { createHmac } from 'node:crypto'
import { problem } from '../http.mjs'
import { record } from './audit.mjs'
import { expired } from './sessions.mjs'

const fail = (message) => {
  throw problem(400, 'invalid_settings', message)
}
const value = (fallback, parse) => ({ fallback: String(fallback), parse })
const text = (max, fallback = '', multiline = false) =>
  value(fallback, (raw) => {
    const forbidden = multiline ? /[\x00-\x08\x0b-\x1f\x7f]/ : /[\x00-\x1f\x7f]/
    if (typeof raw !== 'string' || raw.length > max || forbidden.test(raw))
      fail(`请使用 ${max} 个字符以内的有效文本`)
    return raw
  })
const number = (fallback, min, max) =>
  value(fallback, (raw) => {
    if (
      !['number', 'string'].includes(typeof raw) ||
      !/^\d+$/.test(String(raw)) ||
      !Number.isSafeInteger(Number(raw)) ||
      +raw < min ||
      +raw > max
    )
      fail(`请输入 ${min} 至 ${max} 之间的整数`)
    return String(Number(raw))
  })
const choice = (fallback, ...others) =>
  value(fallback, (raw) => {
    if (![fallback, ...others].includes(raw)) fail('请选择支持的选项')
    return raw
  })
const bool = (fallback) =>
  value(fallback, (raw) => {
    if (![true, false, 'true', 'false'].includes(raw)) fail('请选择开关状态')
    return String(raw)
  })
const display = {
  site_title: text(128, 'Donson Monitor'),
  site_subtitle: text(128),
  site_description: text(512, '服务器与网站状态'),
}
const collection = {
  record_enabled: bool(true),
  record_preserve_time: number(72, 1, 72),
  ping_record_preserve_time: number(72, 1, 72),
  audit_log_preserve_time: number(2160, 24, 87600),
  ...Object.fromEntries(
    Object.entries(collectionLimits).map(([key, { fallback, min, max }]) => [
      key,
      number(fallback, min, max),
    ]),
  ),
}
const channel = {
  notification_method: choice('none', 'telegram', 'email', 'webhook'),
  enable_ip_change_notification: bool(false),
  offline_notify_never_reported: bool(false),
  offline_confirm_rounds: number(defaultOfflineRounds, 1, 10),
  email_smtp_host: text(253),
  email_smtp_port: number(587, 1, 65535),
  email_smtp_security: choice('starttls', 'tls'),
  email_smtp_auth_method: choice('plain', 'login'),
  email_smtp_from_name: text(128, 'Donson Monitor'),
  webhook_format: choice('generic', 'slack', 'discord', 'feishu', 'dingtalk', 'wecom', 'custom'),
  webhook_method: choice('POST', 'GET'),
  webhook_content_type: text(128, 'application/json'),
  webhook_retry_count: number(1, 1, 3),
}
const hidden = {
  telegram_bot_token: text(256),
  telegram_chat_id: text(128),
  email_smtp_username: text(255),
  email_smtp_password: text(512),
  email_smtp_from_address: text(254),
  email_smtp_recipients: text(4000, '', true),
  webhook_url: text(2048),
  webhook_secret: text(512),
  webhook_headers_json: text(4000, '', true),
  webhook_body_template: text(8000, '', true),
  webhook_username: text(256),
  webhook_password: text(512),
}
const fields = { ...display, ...collection, ...channel, ...hidden }
function validHost(name, self) {
  return (
    name.length <= 253 &&
    name.toLowerCase() !== self &&
    name.includes('.') &&
    !/(?:^|\.)(localhost|local|internal|lan|home|arpa)$/i.test(name) &&
    /^[a-z][a-z0-9-]*$/i.test(name.split('.').at(-1)) &&
    name.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
  )
}
function webhook(input, self) {
  let endpoint
  try {
    endpoint = new URL(input)
  } catch {
    fail('请输入完整的 Webhook 地址')
  }
  if (
    !/^https:\/\//i.test(input) ||
    /[\x00-\x20\\#]/.test(input) ||
    endpoint.username ||
    endpoint.password ||
    !validHost(endpoint.hostname, self) ||
    endpoint.port === '0'
  )
    fail('Webhook 需要站外的 HTTPS 域名，地址中不能有登录凭据')
  return endpoint.origin
}
function checkHeaders(text) {
  let headers
  try {
    headers = JSON.parse(text)
  } catch {
    fail('请求头需要有效的 JSON 对象')
  }
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) fail('请求头需要 JSON 对象')
  const reserved = new Set([
    'host',
    'content-length',
    'connection',
    'transfer-encoding',
    'expect',
    'proxy-authorization',
    'upgrade',
    'proxy-connection',
    'te',
    'trailer',
    'keep-alive',
    '__proto__',
    'prototype',
    'constructor',
  ])
  for (const [name, v] of Object.entries(headers)) {
    const normalized = name.toLowerCase()
    if (
      reserved.has(normalized) ||
      !/^[a-z0-9_-]+$/.test(normalized) ||
      typeof v !== 'string' ||
      /[^\x20-\x7e]/.test(v)
    )
      fail('请求头含有重复、保留或无效的字段')
    reserved.add(normalized)
  }
  return reserved.has('authorization')
}
const address = (str) =>
  str.length <= 254 && /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(str)

function validate(original, change, self) {
  const next = { ...original, ...change }
  if (change.site_title !== undefined && !change.site_title.trim()) fail('请输入站点名称')
  if (change.email_smtp_host && !validHost(next.email_smtp_host, self)) fail('请填写公网 SMTP 域名')
  if (change.email_smtp_from_address && !address(change.email_smtp_from_address)) fail('请检查发件地址')
  if (change.email_smtp_recipients) {
    const entries = change.email_smtp_recipients
      .split(/[,;\n]/)
      .map((e) => e.trim())
      .filter(Boolean)
    if (!entries.length || entries.length > 20 || !entries.every(address)) fail('请填写 1 至 20 个收件地址')
    change.email_smtp_recipients = [...new Set(entries)].join(',')
  }
  if (change.telegram_bot_token && !/^\d{1,24}:[\w-]{12,224}$/.test(change.telegram_bot_token))
    fail('请检查 Telegram 机器人令牌')
  if (change.telegram_chat_id && !/^(?:-?\d{1,24}|@[a-zA-Z0-9_]{4,64})$/.test(change.telegram_chat_id))
    fail('请检查 Telegram 会话编号')
  if (
    change.webhook_content_type !== undefined &&
    !/^[\w.+-]+\/[\w.+-]+(?:;\s*charset=[\w-]+)?$/i.test(change.webhook_content_type)
  )
    fail('请检查请求内容类型')
  if (
    (Object.hasOwn(change, 'webhook_headers_json') ||
      Object.hasOwn(change, 'webhook_username') ||
      Object.hasOwn(change, 'webhook_password')) &&
    next.webhook_headers_json &&
    checkHeaders(next.webhook_headers_json) &&
    (next.webhook_username || next.webhook_password)
  )
    fail('自定义认证请求头与账号密码只能使用一项')

  // A changed destination must never silently receive the prior host's secrets.
  const retained = (keys) => keys.some((k) => populated(original, k) && !Object.hasOwn(change, k))
  if (next.webhook_url && change.webhook_url) {
    const origin = webhook(change.webhook_url, self)
    let oldOrigin
    try {
      oldOrigin = new URL(original.webhook_url).origin
    } catch {}
    const customBody =
      original.webhook_body_template !== '{"message":"{{message}}","title":"{{title}}"}' &&
      retained(['webhook_body_template'])
    if (
      oldOrigin !== origin &&
      (customBody ||
        retained(['webhook_headers_json', 'webhook_username', 'webhook_password', 'webhook_secret']))
    )
      fail('更换 Webhook 域名时，请重新填写或清除原有凭据')
  }
  if (
    next.email_smtp_host &&
    ['email_smtp_host', 'email_smtp_port', 'email_smtp_security'].some((k) => next[k] !== original[k]) &&
    retained(['email_smtp_username', 'email_smtp_password'])
  )
    fail('更换 SMTP 服务器时，请重新填写或清除原有凭据')
  if (change.notification_method && change.notification_method !== 'none' && !configured(next))
    fail('请先补齐通知渠道的必填信息')
}

function parsePatch(body) {
  const { revision, values = {}, clear = [] } = body
  if (
    Object.keys(body).some((k) => !['revision', 'values', 'clear'].includes(k)) ||
    !values ||
    typeof values !== 'object' ||
    Array.isArray(values) ||
    !Array.isArray(clear) ||
    typeof revision !== 'string' ||
    !revision
  )
    fail('请重新读取设置后再保存')
  const patch = {}
  for (const [name, raw] of Object.entries(values)) {
    if (!Object.hasOwn(fields, name)) fail('包含不支持的设置项')
    const data = fields[name].parse(raw)
    if (Object.hasOwn(hidden, name) && !data.trim()) continue
    patch[name] = data
  }
  for (const name of clear) {
    if (typeof name !== 'string' || !Object.hasOwn(hidden, name) || Object.hasOwn(patch, name))
      fail('请选择要清除的凭据')
    patch[name] = ''
  }
  return patch
}

async function read(db, schema) {
  const keys = Object.keys(schema)
  const { rows } = await db.query('select key,value from public.settings where key=any($1::text[])', [keys])
  const result = Object.fromEntries(keys.map((k) => [k, schema[k].fallback]))
  for (const { key, value } of rows) result[key] = value
  return result
}

export function settings(s, devices) {
  const self = new URL(s.origin).hostname.toLowerCase()
  const publicSettings = () => read(s.pool, display)
  // Do not expose a plain digest of low-entropy credentials to the browser.
  const revisionOf = (state) =>
    createHmac('sha256', s.jwt).update('settings:').update(JSON.stringify(state)).digest('base64url')
  function project(state) {
    const values = {},
      flags = {}
    for (const [name, val] of Object.entries(state)) {
      if (Object.hasOwn(hidden, name)) flags[name] = populated(state, name)
      else values[name] = val
    }
    return { values, configured: flags, revision: revisionOf(state), channelReady: configured(state) }
  }
  async function save(ctx) {
    const patch = parsePatch(ctx.body)
    if (Object.keys(patch).some((k) => !Object.hasOwn(display, k))) devices.requireVerified(ctx.user)
    const result = await transaction(s.pool, async (client) => {
      // Serialize even concurrent first inserts of a new preference, without locking the whole table.
      await client.query("select pg_advisory_xact_lock(hashtextextended('donson-monitor:settings', 0))")
      const actor = await client.query(
        'select 1 from public.users where uuid=$1 and session_version=$2 for share',
        [ctx.user.uuid, ctx.user.session_version],
      )
      devices.get(ctx.user)
      if (!actor.rowCount) throw expired()
      const state = await read(client, fields)
      if (revisionOf(state) !== ctx.body.revision)
        throw problem(409, 'settings_changed', '设置已在别处更新，请刷新后再编辑')
      validate(state, patch, self)
      const changes = Object.keys(patch).filter((k) => patch[k] !== state[k])
      if (changes.length) {
        await client.query(
          `insert into public.settings(key,value) select * from unnest($1::text[],$2::text[])
          on conflict (key) do update set value=excluded.value`,
          [changes, changes.map((k) => patch[k])],
        )
        await record(client, ctx, 'settings_changed', `更新 ${changes.length} 项设置`)
      }
      return { state: project({ ...state, ...patch }), changed: changes.length > 0 }
    })
    if (result.changed) await s.fleet?.invalidate?.()
    return result.state
  }
  s.api.route('GET', '/api/public/settings', 'public', publicSettings)
  s.api.route('GET', '/api/admin/settings', 'session', async () => project(await read(s.pool, fields)))
  s.api.route('PATCH', '/api/admin/settings', 'session', save)
  return publicSettings
}
