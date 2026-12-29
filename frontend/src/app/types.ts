export interface SiteInfo {
  site_title: string
  site_subtitle: string
  site_description: string
}
export interface Sample {
  time: string
  cpu: number | null
  gpu: number | null
  ram: number | null
  ram_total: number | null
  swap: number | null
  swap_total: number | null
  load: number | null
  temp: number | null
  disk: number | null
  disk_total: number | null
  net_in: number | null
  net_out: number | null
  net_total_up: number | null
  net_total_down: number | null
  process_count: number | null
  connections: number | null
  connections_udp: number | null
  uptime: number | null
  disk_source?: string
  disk_sampled_at?: number
  gpus?: {
    device_index: number | null
    device_name: string
    mem_total: number | null
    mem_used: number | null
    utilization: number | null
    temperature: number | null
  }[]
}
export type TrafficMode =
  'sum' | 'max' | 'min' | 'up' | 'down' | 'unlimited' | `bandwidth:${number}${'M' | 'G'}bps`
export interface Machine {
  uuid: string
  name: string
  region: string
  group: string
  tags: string
  public_remark: string
  hidden?: boolean
  price: number
  billing_cycle: number
  auto_renewal: boolean
  currency: string
  expired_at: string | null
  traffic_limit: number
  traffic_limit_type: TrafficMode
  traffic_reset_day: number
  sort_order: number
  cpu_name: string
  virtualization: string
  arch: string
  cpu_cores: number
  os: string
  kernel_version: string
  gpu_name: string
  mem_total: number
  swap_total: number
  disk_total: number
  version: string
  has_ipv4: boolean
  has_ipv6: boolean
  status: 'online' | 'offline' | 'syncing' | 'unknown'
  last_seen: string | null
  latest: Sample | null
  remark?: string
  ipv4?: string
  ipv6?: string
  token_last_used_at?: string
  token_rotated_at?: string
}
export type Snapshot = { time: string; settings: SiteInfo; clients: Machine[]; snapshot?: string }
export type LinkState = 'connecting' | 'live' | 'offline' | 'polling' | 'frozen'
export interface Series {
  count: number
  lost: number
  mean_ms: number | null
  points: { time: string; value: number }[]
}
export interface History {
  hours: number
  samples: Sample[]
  pings: (Series & { id: number; name: string; type: string; interval_sec: number })[]
}
export interface Throughput {
  hours: number
  until: string
  interval: number
  samples: { time: string; down: number; up: number; reporters: number }[]
}
export interface Check {
  checked_at: string
  ok: boolean
  status_code: number | null
  latency_ms: number | null
  effective_reason: string | null
  source_type: 'agent' | 'worker' | null
  unversioned?: boolean
}
export interface Website {
  id: number
  name: string
  url: string | null
  method: 'GET' | 'HEAD' | 'TCP'
  enabled: boolean
  status: 'up' | 'down' | 'pending' | 'paused'
  interval_sec: number
  probe_priority: boolean
  probe_expires_at: string | null
  last_checked_at: string | null
  last_status_code: number | null
  last_latency_ms: number | null
  last_effective_reason: string | null
  down_since: string | null
  source_type: Check['source_type']
  fallback_check: Check | null
  samples: number
  successes: number
  checks: Check[]
  next?: string | null
  series?: string
  as_of?: string
  trend?: [string, number | null, boolean][]
}
export interface ManagedSite extends Website {
  url: string
  hidden: boolean
  hide_url: boolean
  expected_status_min: number
  expected_status_max: number
  timeout_sec: number
  grace_period_sec: number
  agent_probe_mode: 'off' | 'selected' | 'country_auto'
  agent_probe_clients: string[]
  agent_probe_limit: number
  agent_probe_status_enabled: boolean
  probe_assignment?: { assigned: number; limited: number }
  config_revision: string
  sort_order: number
}
export type Sites<T = Website> = { websites: T[]; as_of: string }
export type Task = {
  id: number
  name: string
  type: 'icmp' | 'tcp' | 'http'
  target: string
  interval_sec: number
  all_clients: boolean
  clients: string[]
  sort_order: number
}
export type Session = {
  authenticated: true
  username: string
  publicOrigin: string
  csrf: string
  mfa: boolean
  recoveryRemaining: number
  expiresAt: string
  verifiedUntil: string
}
export type Account = Session | { authenticated: false }
export type Settings = {
  values: Record<string, string>
  configured: Record<string, boolean>
  revision: string
  channelReady: boolean
}
export type LoadRule = {
  id: number
  name: string
  clients: string[]
  metric: string
  threshold: number
  ratio: number
  interval_min: number
  last_notified: string | null
}
export type Alerts = {
  offline: { client: string; enable: boolean; grace_period: number; last_notified: string | null }[]
  expiry: { client: string; enable: boolean; advance_days: number; last_notified: string | null }[]
  load: LoadRule[]
}
export type Audit = {
  entries: { id: string; time: string; user: string; action: string; detail: string; level: string }[]
  next: string | null
}
export type SystemInfo = {
  version?: string
  uptime: number
  memory: { rss: number; heap: number }
  cpuSeconds: number
  node: string
  database: { version: string; bytes: number; historyBytes: number }
  schedule: boolean
  checks: {
    running: boolean
    last_started_at: string | null
    last_finished_at: string | null
    last_pruned_at: string | null
    last_error: string | null
    checked: number
    alerts: number
    pruned: number
  } | null
  fleet: {
    nodes: number
    online: number
    agents: number
    viewers: number
    activeViewers: number
    history: {
      enabled: boolean
      blocked: boolean
      stale: boolean
      rows: number
      estimatedBytes: number
      allocatedBytes: number
      checkedAt: string
      rowLimit: number
      byteLimit: number
    }
  } | null
}
