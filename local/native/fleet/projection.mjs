import { publicAddress } from './address.mjs'
import { collectionLimits } from '../collection.mjs'

const metricKeys = [
  'cpu',
  'gpu',
  'ram',
  'ram_total',
  'swap',
  'swap_total',
  'load',
  'temp',
  'disk',
  'disk_total',
  'net_in',
  'net_out',
  'net_total_up',
  'net_total_down',
  'process_count',
  'connections',
  'connections_udp',
  'uptime',
]
const sharedKeys = [
  'uuid',
  'name',
  'region',
  'group',
  'public_remark',
  'currency',
  'traffic_limit_type',
  'cpu_name',
  'virtualization',
  'arch',
  'os',
  'kernel_version',
  'gpu_name',
  'version',
]
const sharedNumbers = [
  'price',
  'billing_cycle',
  'traffic_limit',
  'traffic_reset_day',
  'sort_order',
  'cpu_cores',
  'mem_total',
  'swap_total',
  'disk_total',
]
const adminKeys = ['remark', 'ipv4', 'ipv6']
const gpuKeys = ['device_index', 'mem_total', 'mem_used', 'utilization', 'temperature']
const cfgKeys = [
  'site_title',
  'site_subtitle',
  'site_description',
  'record_enabled',
  ...Object.keys(collectionLimits),
]

function numbers(row, keys) {
  const result = {}
  for (const key of keys) {
    const n = row[key]
    result[key] =
      n != null && (typeof n === 'number' || typeof n === 'string') && Number.isFinite(Number(n))
        ? Number(n)
        : null
  }
  return result
}
const iso = (value) => (value ? new Date(value).toISOString() : null)
const textFields = (row, keys) =>
  Object.fromEntries(keys.map((k) => [k, typeof row[k] === 'string' ? row[k] : '']))

// Reports and stored JSON are both untrusted. Project nested GPU data as strictly as the parent.
export function safeSample(row) {
  if (!row?.time) return null
  const record = { time: iso(row.time), ...numbers(row, metricKeys) }
  for (const key of metricKeys) if (key !== 'temp' && record[key] === -1) record[key] = null
  if (!record.disk_total) {
    record.disk_total = null
    if (!record.disk) record.disk = null
  }
  if (row.disk_source === 'directory' && Number.isSafeInteger(row.disk_sampled_at)) {
    record.disk_source = row.disk_source
    record.disk_sampled_at = row.disk_sampled_at
  }
  if (Array.isArray(row.gpus))
    record.gpus = row.gpus
      .slice(0, 16)
      .filter((d) => d && typeof d === 'object')
      .map((gpu) => ({
        ...numbers(gpu, gpuKeys),
        device_name: typeof gpu.device_name === 'string' ? gpu.device_name.slice(0, 128) : '',
      }))
  return record
}

export function project(node, admin, status, readingsOnly = false) {
  if (!node || (node.hidden && !admin)) return null
  if (readingsOnly)
    return { uuid: node.uuid, last_seen: iso(node.seen), status, latest: safeSample(node.latest) }
  return {
    ...textFields(node, sharedKeys),
    ...numbers(node, sharedNumbers),
    tags: admin
      ? node.tags
      : node.tags
          .split(/[;,]/)
          .map((t) => t.trim())
          .filter((t) => t && !/^(?:ipv?|v)[46](?:<\w+>)?$/i.test(t))
          .join(';'),
    hidden: Boolean(node.hidden),
    auto_renewal: Boolean(node.auto_renewal),
    expired_at: iso(node.expired_at),
    has_ipv4: publicAddress(node.ipv4, 4),
    has_ipv6: publicAddress(node.ipv6, 6),
    ...(admin
      ? {
          ...textFields(node, adminKeys),
          token_last_used_at: iso(node.token_last_used_at),
          token_rotated_at: iso(node.token_rotated_at),
        }
      : {}),
    latest: safeSample(node.latest),
    last_seen: iso(node.seen),
    status,
  }
}

export async function readSettings(pool) {
  const { rows } = await pool.query('select key,value from settings where key=any($1::text[])', [cfgKeys])
  const values = Object.fromEntries(rows.map((r) => [r.key, r.value]))
  const settings = {
    site: textFields(values, ['site_title', 'site_subtitle', 'site_description']),
    recording: values.record_enabled !== 'false',
  }
  for (const [key, { field, min, max, fallback }] of Object.entries(collectionLimits)) {
    const n = Number(values[key])
    settings[field] = Number.isInteger(n) && n >= min && n <= max ? n : fallback
  }
  return settings
}

export async function readRoster(pool) {
  const { rows } =
    await pool.query(`select c.uuid,c.name,c.region,c."group",c.tags,c.price,c.billing_cycle,c.currency,
    c.public_remark,c.hidden,c.auto_renewal,c.expired_at,c.traffic_limit,c.traffic_limit_type,c.traffic_reset_day,
    c.sort_order,c.cpu_name,c.virtualization,c.arch,c.cpu_cores,c.os,c.kernel_version,c.gpu_name,c.mem_total,
    c.swap_total,c.disk_total,c.version,c.ipv4,c.ipv6,c.remark,c.token_rotated_at,c.token_last_used_at,
    to_jsonb(r) as latest,g.devices_json as gpus,latency.clocks
    from clients c left join lateral (
      select * from records where client=c.uuid order by time desc,id desc limit 1
    ) r on true left join lateral (
      select devices_json from gpu_snapshots where client=c.uuid and time=r.time order by id desc limit 1
    ) g on true left join lateral (
      select jsonb_object_agg(id,stamp) as clocks from (
        select id,extract(epoch from max(time))*1000 as stamp from (
          select time,jsonb_object_keys(case when jsonb_typeof(values_json)='object' then values_json else '{}'::jsonb end) id
          from ping_snapshots where client=c.uuid and time>=now()-interval '1 hour'
          union all select time,task_id::text from ping_records where client=c.uuid and time>=now()-interval '1 hour'
        ) points group by id
      ) last_point
    ) latency on true order by c.sort_order,c.name,c.uuid`)
  return new Map(
    rows.map(({ gpus, latest, clocks, ...row }) => {
      const seen = latest ? Date.parse(latest.time) : 0
      return [
        row.uuid,
        {
          ...row,
          clocks: clocks ?? {},
          latest: latest ? safeSample({ ...latest, gpus }) : null,
          seen,
          persisted: seen,
        },
      ]
    }),
  )
}
