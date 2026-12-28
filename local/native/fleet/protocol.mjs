import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import { problem } from '../http.mjs'
import { publicAddress } from './address.mjs'

const maxBytes = Number.MAX_SAFE_INTEGER
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const number = (v) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN)
const bad = () => problem(400, 'invalid_report', '探针上报格式不正确')
const safeText = (v, n) =>
  typeof v === 'string'
    ? v
        .replace(/[\x00-\x1f\x7f]/g, '')
        .trim()
        .slice(0, n)
    : ''
const measurement = (v, max = maxBytes, min = 0) => {
  const value = number(v)
  return Number.isFinite(value) && value >= min && value <= max ? value : null
}
const integer = (v, max = maxBytes) => {
  const value = measurement(v, max)
  return value === null ? null : Math.trunc(value)
}
export const fingerprint = (token) => 'sha256:' + createHash('sha256').update(token).digest('hex')
export const forbidden = () => problem(401, 'agent_unauthorized', '探针凭据无效')

// A legacy row may only have a plaintext token. Never return or cache that token.
const matchToken = `(token_hash=$1 or (nullif(token_hash,'') is null and nullif(token,'') is not null
    and 'sha256:'||encode(sha256(convert_to(token,'UTF8')),'hex')=$1))`
export function rate(s, key, count, ctx) {
  if (!s.limit('fleet:' + key, count, 60_000)) {
    ctx?.res?.setHeader('Retry-After', '60')
    throw problem(429, 'rate_limited', '操作过于频繁，请稍后再试')
  }
}
export async function authenticate(s, ctx) {
  rate(s, 'attempt:' + ctx.ip, 240, ctx)
  const authorization = ctx.req.headers.authorization || ''
  const token = /^Bearer ([A-Za-z0-9._:-]{32,256})$/i.exec(authorization)?.[1]
  if (token && !/^sha256:[a-f0-9]{64}$/i.test(token) && ctx.req.headersDistinct.authorization?.length === 1) {
    const digest = fingerprint(token)
    const { rows } = await s.pool.query(`select uuid from clients where ${matchToken} limit 2`, [digest])
    if (rows.length === 1) return { uuid: rows[0].uuid, digest, ip: ctx.ip }
  }
  rate(s, 'failure:' + ctx.ip, 6, ctx)
  throw forbidden()
}
export async function verifyAgent(db, actor, lock = false) {
  const { rows } = await db.query(
    `select uuid from clients where uuid=$2 and ${matchToken} ${lock ? 'for no key update' : ''}`,
    [actor.digest, actor.uuid],
  )
  if (!rows[0]) throw forbidden()
}

function gpuReading(device, index) {
  if (!isObject(device)) throw bad()
  const mem_total = integer(device.mem_total ?? device.memory_total)
  return {
    device_index: integer(device.device_index ?? device.index, 1024) ?? index,
    device_name: safeText(device.device_name ?? device.name, 128),
    mem_total,
    mem_used: integer(device.mem_used ?? device.memory_used, mem_total || maxBytes),
    utilization: measurement(device.utilization, 100),
    temperature: measurement(device.temperature, 150, -100),
  }
}

function readSample(row, received) {
  if (!isObject(row)) throw bad()
  const cpu = measurement(row.cpu?.usage ?? row.cpu, 100)
  if (cpu === null && row.cpu !== null) throw bad()
  const at = integer(row.timestamp)
  const stamp = at && at <= received + 60_000 ? at : received
  if (stamp < received - 31 * 86400_000) throw bad()
  const devices = row.gpus ?? row.gpu?.detailed_info ?? []
  if (!Array.isArray(devices) || devices.length > 16) throw bad()
  const sample = {
    time: new Date(stamp).toISOString(),
    cpu,
    gpu: measurement(row.gpu?.average_usage ?? row.gpu, 100),
    ram: integer(row.ram?.used ?? row.ram),
    ram_total: integer(row.ram_total ?? row.ram?.total),
    swap: integer(row.swap?.used ?? row.swap),
    swap_total: integer(row.swap_total ?? row.swap?.total),
    load: measurement(row.load?.load1 ?? row.load, 10000),
    temp: measurement(row.temp, 150, -100),
    disk: integer(row.disk?.used ?? row.disk),
    disk_total: integer(row.disk_total ?? row.disk?.total),
    net_in: integer(row.net_in ?? row.network?.down),
    net_out: integer(row.net_out ?? row.network?.up),
    net_total_up: integer(row.net_total_up ?? row.network?.totalUp),
    net_total_down: integer(row.net_total_down ?? row.network?.totalDown),
    process_count: integer(row.process_count ?? row.process, 10_000_000),
    connections: integer(row.connections?.tcp ?? row.connections, 10_000_000),
    connections_udp: integer(row.connections_udp ?? row.connections?.udp, 10_000_000),
    uptime: integer(row.uptime),
    gpus: devices.map(gpuReading),
  }
  if (row.disk_source !== undefined || row.disk_sampled_at !== undefined) {
    if (
      row.disk_source === 'directory' &&
      sample.disk !== null &&
      Number.isSafeInteger(row.disk_sampled_at) &&
      row.disk_sampled_at > 0 &&
      row.disk_sampled_at <= received + 60_000
    ) {
      sample.disk_source = 'directory'
      sample.disk_sampled_at = row.disk_sampled_at
    } else sample.disk = null
  }
  if (sample.disk === null) sample.disk_total = null
  return sample
}

// A carrier report can contain a point measured before a reconnect. Never let the
// agent's timestamp replace the server-side receipt clock used for availability.
export function decode(input, received) {
  if (!isObject(input)) throw bad()
  const batch = 'reports' in input ? input.reports : [input.type === 'report' ? input.data : input]
  if (!Array.isArray(batch) || !batch.length || batch.length > 300) throw bad()
  return batch
    .map((row) => {
      const sample = readSample(row, received)
      const pings = row.ping_results ?? row.ping?.results ?? []
      const probes = row.website_probe_results ?? []
      if (!Array.isArray(pings) || pings.length > 50 || !Array.isArray(probes) || probes.length > 20)
        throw bad()
      return {
        sample,
        pings,
        probes,
        info: isObject(row.basic_info) ? row.basic_info : {},
        ipv4: row.ipv4,
        ipv6: row.ipv6,
        version: row.version,
        interval: integer(row.report_interval, 86400),
      }
    })
    .sort((a, b) => a.sample.time.localeCompare(b.sample.time))
}

export function agentMetadata(node, reports) {
  const fields = {}
  for (const { info, version, ipv4, ipv6, sample } of reports) {
    for (const key of ['cpu_name', 'virtualization', 'arch', 'os', 'kernel_version', 'gpu_name']) {
      const value = safeText(info[key], key === 'cpu_name' || key === 'gpu_name' ? 256 : 128)
      if (value) fields[key] = value
    }
    const ver = safeText(version ?? info.version, 128)
    if (ver) fields.version = ver
    if (!node.region && safeText(info.region, 128)) fields.region = safeText(info.region, 128)
    const cores = integer(info.cpu_cores, 65535)
    if (cores) fields.cpu_cores = cores
    for (const [key, val] of [
      ['mem_total', sample.ram_total],
      ['swap_total', sample.swap_total],
      ['disk_total', sample.disk_total],
    ]) {
      const value = integer(info[key]) ?? val
      if (value !== null && (value > 0 || key === 'swap_total')) fields[key] = value
    }
    for (const [key, reported, family] of [
      ['ipv4', ipv4, 4],
      ['ipv6', ipv6, 6],
    ]) {
      // A failed discovery or an interface-only private address must not erase a
      // previously known public capability. Never infer it from the proxy address.
      const addr = [info[key], reported].find(
        (raw) => typeof raw === 'string' && isIP(raw) === family && publicAddress(raw, family),
      )
      if (addr) fields[key] = addr
    }
  }
  return Object.fromEntries(Object.entries(fields).filter(([key, v]) => String(v) !== String(node[key])))
}
