// Only a fixed, short description may enter the public summary. No raw error strings or destinations.
type CheckResult = {
  status: string
  method?: string
  last_raw_status_code?: number | null
  last_status_code?: number | null
  last_effective_reason?: string | null
}
const failures = new Map([
  ['timeout', '检测超时'],
  ['unsafe_redirect', '跳转受限'],
  ['unsafe_host', '地址受限'],
  ['dns_error', 'DNS 失败'],
  ['tls_error', 'TLS 失败'],
  ['network_error', '连接失败'],
  ['probe_failed', '探针异常'],
  ['http_status_mismatch', '响应异常'],
])
export function websiteOutcome(result: CheckResult) {
  if (result.status !== 'down') return null
  const reason = result.last_effective_reason ?? ''
  if (reason === 'unsafe_redirect' || reason === 'unsafe_host') return failures.get(reason)!
  const code = result.last_raw_status_code ?? result.last_status_code
  if (result.method !== 'TCP' && typeof code === 'number' && Number.isInteger(code) && code >= 100 && code < 600) {
    return `HTTP ${code}`
  }
  return failures.get(reason) ?? '检测失败'
}
export function checkDuration(ms?: number | null) {
  return typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? `${ms} ms` : '—'
}
