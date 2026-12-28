// The archive-compatible watermark measures live tuples plus a conservative index
// allowance. Allocated space can persist after expiration; expose it separately.
const tables = ['records', 'gpu_records', 'gpu_snapshots', 'ping_records', 'ping_snapshots']
const measure = `select sum(n)::float8 as rows,sum(bytes+n*192)::float8 as estimate,sum(allocated)::float8 as allocated
  from (${tables
    .map(
      (t) => `select count(*) n,coalesce(sum(pg_column_size(r)),0) bytes,
    pg_total_relation_size('public.${t}') allocated from public.${t} r`,
    )
    .join(' union all ')}) totals`

export function capacity(pool) {
  let reading,
    pending,
    blocked = false,
    stale = false,
    validUntil = 0
  let addedRows = 0,
    addedBytes = 0
  function refresh(cfg, force = false) {
    if (pending) return pending
    const now = Date.now()
    if (!force && now < validUntil) return
    pending = pool
      .query(measure)
      .then(({ rows: [record] }) => {
        const ratio = Math.max(record.rows / cfg.rowLimit, record.estimate / cfg.byteLimit)
        blocked = !Number.isFinite(ratio) || (blocked ? ratio > 0.8 : ratio >= 1)
        reading = {
          rows: record.rows,
          estimatedBytes: record.estimate,
          allocatedBytes: record.allocated,
          checkedAt: new Date(now).toISOString(),
        }
        addedRows = 0
        addedBytes = 0
        stale = false
        validUntil = now + (blocked || ratio > 0.9 ? 60_000 : 600_000)
      })
      .catch(() => {
        stale = true
        validUntil = now + 30_000
        if (!reading) blocked = true
        console.error('History capacity reading failed')
      })
      .finally(() => {
        pending = undefined
      })
    return pending
  }
  async function reserve(cfg, samples, pings) {
    if (!cfg.recording) return false
    if (!samples.length && !pings.length) return false
    await refresh(cfg)
    if (blocked) return false
    const gpus = samples.filter((x) => x.gpus.length)
    const rows = samples.length + gpus.length + pings.length
    const bytes =
      rows * 512 +
      gpus.reduce((total, x) => total + Buffer.byteLength(JSON.stringify(x.gpus)), 0) +
      pings.reduce((total, x) => total + Object.keys(x.values_json).length * 24, 0)
    // Reserve before the first async write so simultaneous nodes cannot each
    // claim the remaining space. A failed/replayed delivery overcounts until refresh.
    if (
      reading.rows + addedRows + rows > cfg.rowLimit ||
      reading.estimatedBytes + addedBytes + bytes > cfg.byteLimit
    ) {
      blocked = true
      validUntil = Date.now() + 30_000
      return false
    }
    addedRows += rows
    addedBytes += bytes
    return true
  }
  function status(cfg) {
    return {
      ...reading,
      enabled: cfg.recording,
      blocked,
      stale: stale || Date.now() >= validUntil,
      rowLimit: cfg.rowLimit,
      byteLimit: cfg.byteLimit,
    }
  }
  return { refresh, reserve, status }
}
