import { configured } from '../channel.mjs'
export { configured }
import { sendMail } from './mail.mjs'
import { createHmac } from 'node:crypto'
import { isIP } from 'node:net'
import { validateHeaderName, validateHeaderValue } from 'node:http'
import { hostname, pin, requestPinned, targetUrl } from './outbound.mjs'

const jsonType = 'application/json'
const sign = (key, message, encoding = 'base64') => createHmac('sha256', key).update(message).digest(encoding)
const deniedHeaders = new Set([
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'expect',
  'upgrade',
  'te',
  'trailer',
  'proxy-authorization',
  'proxy-connection',
  'content-type',
  '__proto__',
  'prototype',
  'constructor',
])
function customHeaders(config) {
  const raw = JSON.parse(config.webhook_headers_json || '{}')
  if (!raw || Array.isArray(raw) || typeof raw !== 'object') throw Error('Invalid headers')
  const result = Object.create(null)
  for (const [name, value] of Object.entries(raw)) {
    const key = name.toLowerCase()
    if (deniedHeaders.has(key) || typeof value !== 'string' || Object.hasOwn(result, key))
      throw Error('Invalid header')
    validateHeaderName(key)
    validateHeaderValue(key, value)
    result[key] = value
  }
  if (config.webhook_username || config.webhook_password) {
    if (!config.webhook_username || !config.webhook_password || result.authorization)
      throw Error('Invalid credentials')
    result.authorization =
      'Basic ' + Buffer.from(config.webhook_username + ':' + config.webhook_password).toString('base64')
  }
  return result
}
function customRequest(config, event) {
  const values = {
    title: event.title,
    message: event.body,
    client: event.name || '',
    time: event.time,
    event: event.action,
    source: 'Donson Monitor',
    emoji: '',
  }
  const render = (template, escape) =>
    template.replace(/\{\{(title|message|event|client|time|source|emoji)\}\}/g, (_, key) =>
      escape(values[key]),
    )
  const headers = customHeaders(config)
  if (config.webhook_method === 'GET') {
    const url = targetUrl(render(config.webhook_url, encodeURIComponent))
    if (url.origin !== targetUrl(config.webhook_url).origin) throw Error('Host substitution is forbidden')
    return { url, method: 'GET', headers }
  }
  const type = config.webhook_content_type || jsonType
  validateHeaderValue('Content-Type', type)
  headers['Content-Type'] = type
  const json = /^(?:application\/json|application\/[a-z0-9.-]+\+json)(?:\s*;|$)/i.test(type)
  const template = config.webhook_body_template || '{"message":"{{message}}","title":"{{title}}"}'
  const body = render(template, (value) => (json ? JSON.stringify(value).slice(1, -1) : value))
  if (json) JSON.parse(body)
  return { url: targetUrl(config.webhook_url), method: 'POST', body, headers }
}
function webhook(config, event) {
  const { webhook_secret: secret, webhook_format: format = 'generic' } = config
  if (format === 'custom') return customRequest(config, event)
  const url = targetUrl(config.webhook_url)
  const now = Date.now(),
    timestamp = String(Math.floor(now / 1000))
  const headers = { 'Content-Type': jsonType }
  const text = Array.from(event.body)
    .slice(0, format === 'discord' ? 1900 : 4000)
    .join('')
  let payload
  switch (format) {
    case 'slack':
      payload = { text }
      break
    case 'discord':
      payload = { content: text, allowed_mentions: { parse: [] } }
      break
    case 'feishu':
      payload = { msg_type: 'text', content: { text } }
      if (secret) Object.assign(payload, { timestamp, sign: sign(`${timestamp}\n${secret}`, '') })
      break
    case 'dingtalk':
    case 'wecom':
      payload = { msgtype: 'text', text: { content: text } }
      if (format === 'dingtalk' && secret) {
        url.searchParams.set('timestamp', String(now))
        url.searchParams.set('sign', sign(secret, `${now}\n${secret}`))
      }
      break
    case 'generic':
      payload = { source: 'Donson Monitor', subject: event.title, message: text, event_time: event.time }
      break
    default:
      throw Error('Unknown channel')
  }
  const body = JSON.stringify(payload)
  if (format === 'generic' && secret) {
    headers['X-CFVM-Timestamp'] = timestamp
    headers['X-CFVM-Signature'] = 'sha256=' + sign(secret, timestamp + '.' + body, 'hex')
  }
  return { url, method: 'POST', headers, body }
}
function telegram(config, event) {
  if (!/^\d+:[a-zA-Z0-9_-]+$/.test(config.telegram_bot_token)) throw Error('Invalid bot credential')
  return {
    url: targetUrl(`https://api.telegram.org/bot${config.telegram_bot_token}/sendMessage`),
    method: 'POST',
    headers: { 'Content-Type': jsonType },
    body: JSON.stringify({
      chat_id: config.telegram_chat_id,
      text: event.body.slice(0, 4000),
      disable_web_page_preview: true,
    }),
  }
}
// A provider can reject the payload inside HTTP 200. Never persist provider
// response text, request URLs or authentication failure details in diagnostics.
function outcome(response, format) {
  const { status, body } = response
  if (status < 200 || status >= 300) return status === 429 || status >= 500 ? 'retry' : 'failed'
  if (!['telegram', 'wecom', 'feishu', 'dingtalk'].includes(format)) return 'ok'
  const payload = JSON.parse(body)
  if (format === 'telegram') return payload?.ok === true ? 'ok' : 'failed'
  const code = payload?.[format === 'feishu' ? 'code' : 'errcode']
  if (code === 0 || (format === 'dingtalk' && code === '0')) return 'ok'
  if (format === 'feishu' ? code === 11232 : code === -1 || (format === 'wecom' && code === 45009))
    return 'retry'
  return 'failed'
}

export async function deliver(config, event, io = {}) {
  if (!configured(config)) return false
  const timeout = AbortSignal.timeout(10000)
  const signal = io.signal ? AbortSignal.any([io.signal, timeout]) : timeout
  try {
    if (config.notification_method === 'email') return await sendMail(config, event, io, signal)
    const viaBot = config.notification_method === 'telegram'
    const format = viaBot ? 'telegram' : config.webhook_format
    const attempts = viaBot ? 1 : Math.max(1, Math.min(3, Number(config.webhook_retry_count) || 1))
    for (let i = 0; i < attempts; i++) {
      signal.throwIfAborted()
      const packet = viaBot ? telegram(config, event) : webhook(config, event)
      if (
        packet.url.protocol !== 'https:' ||
        isIP(hostname(packet.url.hostname)) ||
        (io.origin && hostname(new URL(io.origin).hostname) === hostname(packet.url.hostname))
      )
        return false
      const destination = await pin(packet.url.hostname, signal, io.lookup)
      const request = io.request ?? requestPinned
      const result = outcome(await request({ ...packet, destination, signal, readBody: true }), format)
      if (result !== 'retry') return result === 'ok'
    }
  } catch {
    return false
  }
  return false
}
