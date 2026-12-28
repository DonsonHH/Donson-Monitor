import type { Machine, Sample, Website } from './types'
export const dash = '—'
export const valid = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const quantities = [0, 1, 2, 3].map(
  (maximumFractionDigits) => new Intl.NumberFormat('zh-CN', { maximumFractionDigits }),
)
export function num(v: number | null | undefined, places = 0) {
  return valid(v) ? (quantities[places] || quantities[0]).format(v) : dash
}
export function portion(v: number | null | undefined, total: number | null | undefined) {
  return valid(v) && valid(total) && total > 0 ? (100 * v) / total : null
}
export function pct(v: number | null | undefined) {
  return valid(v) ? num(v, v > 0 && v < 1 ? 1 : 0) + '%' : dash
}
export function bytes(value: number | null | undefined, rate = false) {
  if (!valid(value) || value < 0) return dash
  const pow = value < 1 ? 0 : Math.min(5, Math.floor(Math.log(value) / Math.log(1024)))
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
  const amount = value / 1024 ** pow
  return num(amount, pow === 0 ? 0 : amount < 10 ? 2 : 1) + ' ' + units[pow] + (rate ? '/s' : '')
}
export const speed = (v: number | null | undefined) => bytes(v, true)
export const ms = (v: number | null | undefined) => (valid(v) ? (v < 0 ? '丢包' : num(v, 1) + ' ms') : dash)
export const temperature = (v: number | null | undefined) => (valid(v) ? num(v, 1) + ' °C' : dash)
export function duration(seconds: number | null | undefined) {
  if (!valid(seconds) || seconds < 0) return dash
  const days = Math.floor(seconds / 86400),
    hours = Math.floor((seconds % 86400) / 3600),
    minutes = Math.floor((seconds % 3600) / 60)
  return days
    ? `${days} 天 ${hours} 时`
    : hours
      ? `${hours} 时 ${minutes} 分`
      : minutes
        ? `${minutes} 分`
        : `${Math.floor(seconds)} 秒`
}
const fmt = (opts: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat('zh-CN', { hourCycle: 'h23', ...opts })
const short = fmt({ hour: '2-digit', minute: '2-digit' }),
  full = fmt({ hour: '2-digit', minute: '2-digit', second: '2-digit' }),
  stamp = fmt({ month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }),
  long = fmt({ year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'Asia/Shanghai' })
export function date(
  v: string | number | null | undefined,
  mode: 'short' | 'time' | 'stamp' | 'date' = 'stamp',
) {
  if (v == null || v === '') return dash
  const time = new Date(v).valueOf()
  if (!Number.isFinite(time)) return dash
  return { short, time: full, stamp, date: long }[mode].format(time)
}
// Billing dates follow the service calendar, including legacy +08 midnight
// timestamps. Keep the form's value date-only so unrelated edits preserve time.
export const expiryDay = (value: string | number) => date(value, 'date').replaceAll('/', '-')
export function locationOf(n: Machine) {
  return (
    [...new Set([n.public_remark?.trim() || n.group?.trim(), n.region?.trim()].filter(Boolean))].join(
      ' · ',
    ) ||
    n.os ||
    '未分组'
  )
}
export function siteOrigin(s: Website) {
  if (!s.url) return ''
  try {
    const url = new URL(s.url)
    return ['https:', 'http:'].includes(url.protocol) ? url.origin : ''
  } catch {
    return ''
  }
}
export const speedCap = (mode: string) => /^bandwidth:(\d+(?:\.\d+)?)([MG]bps)$/i.exec(mode)
export function quotaUsage(n: Machine) {
  const u = n.latest?.net_total_up,
    d = n.latest?.net_total_down
  if (n.traffic_limit_type === 'up') return u ?? null
  if (n.traffic_limit_type === 'down') return d ?? null
  if (!valid(u) || !valid(d)) return null
  return n.traffic_limit_type === 'max'
    ? Math.max(u, d)
    : n.traffic_limit_type === 'min'
      ? Math.min(u, d)
      : u + d
}
export function busy(m: Sample | null) {
  return (
    !!m &&
    [m.cpu, portion(m.ram, m.ram_total), portion(m.disk, m.disk_total)].some((v) => valid(v) && v >= 90)
  )
}
export type Tone = 'good' | 'warn' | 'bad' | 'mute' | 'info'
export function state(n: Machine): [string, Tone] {
  if (n.status === 'offline') return ['离线', 'bad']
  if (n.status === 'syncing') return ['同步中', 'info']
  if (n.status !== 'online') return ['未确认', 'mute']
  return busy(n.latest) ? ['高负载', 'warn'] : ['在线', 'good']
}
export function siteState(site: Website): [string, Tone] {
  if (!site.enabled || site.status === 'paused') return ['已暂停', 'mute']
  if (site.probe_priority && site.probe_expires_at && Date.parse(site.probe_expires_at) <= Date.now())
    return ['等待复核', 'warn']
  if (site.status === 'pending')
    return [site.last_effective_reason === 'probe_expired' ? '等待复核' : '待检查', 'warn']
  if (site.status === 'up') return ['正常', 'good']
  return ['异常', 'bad']
}
const reasons: Record<string, string> = {
  status_in_expected_range: '响应正常',
  reachable_challenge: '已到达验证页',
  http_status_mismatch: '响应码不符',
  tcp_connect: '连接成功',
  timeout: '请求超时',
  connection: '连接失败',
  network_error: '网络异常',
  dns_error: '域名解析失败',
  tls_error: '证书或加密连接异常',
  unsafe_host: '目标受安全策略限制',
  unsafe_redirect: '跳转受安全策略限制',
  redirect_limit: '跳转次数过多',
  probe_expired: '探针结果过期',
  probe_success: '探针检查正常',
  probe_failed: '探针检查失败',
  paused: '已暂停',
  pending: '尚未检查',
  stale: '检查结果过期',
}
export const reason = (code: string | null | undefined, status?: number | null) => {
  const msg = code ? reasons[code] : undefined
  return status && (!msg || code === 'http_status_mismatch') ? 'HTTP ' + status : msg || '暂无结果'
}
export const source = (s: string | null) => (s === 'agent' ? '远端探针' : s === 'worker' ? '本地直检' : dash)
export const availability = (s: Website) => (s.samples ? num((100 * s.successes) / s.samples, 2) + '%' : dash)
export function total(values: (number | null | undefined)[]) {
  const actual = values.filter(valid)
  return actual.length ? actual.reduce((a, b) => a + b, 0) : null
}
export function period(n: Machine) {
  const m = n.latest
  if (!m || !valid(m.net_total_up) || !valid(m.net_total_down)) return null
  return m.net_total_up + m.net_total_down
}
export function price(n: Machine) {
  if (n.price === -1) return '免费'
  if (!n.price) return ''
  const interval = (
    {
      1: '日',
      7: '周',
      28: '月',
      29: '月',
      30: '月',
      31: '月',
      90: '季',
      91: '季',
      92: '季',
      180: '半年',
      182: '半年',
      183: '半年',
      184: '半年',
      365: '年',
      366: '年',
      730: '两年',
      1095: '三年',
      1825: '五年',
    } as Record<number, string>
  )[n.billing_cycle]
  return `${n.currency || ''}${num(n.price, 2)}${n.billing_cycle > 0 ? ' / ' + (interval || n.billing_cycle + ' 天') : n.billing_cycle === -1 ? ' · 一次性' : ''}`
}
export const pathId = encodeURIComponent
