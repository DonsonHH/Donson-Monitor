import { transaction } from '../transaction.mjs'
import { dueLatency, policyGrace, reportGrace, saveLatency, thresholdMs } from './tasks.mjs'
import { agentMetadata, decode, forbidden, rate, verifyAgent } from './protocol.mjs'

export async function applyMetadata(db, uuid, fields) {
  // Field names here are generated exclusively by the two explicit allow-lists.
  const keys = Object.keys(fields)
  if (!keys.length) return
  const set = keys.map((key, i) => `"${key}"=$${i + 2}`).join(',')
  const result = await db.query(`update clients set ${set},updated_at=now() where uuid=$1`, [
    uuid,
    ...Object.values(fields),
  ])
  if (!result.rowCount) throw forbidden()
}

async function saveSamples(db, uuid, samples) {
  if (!samples.length) return
  // Numeric columns that predate nullable measurements need storage sentinels;
  // the public projection restores these to unavailable on every read.
  await db.query(
    `with samples as (select * from jsonb_populate_recordset(null::records,$2::jsonb))
    insert into records (client,time,cpu,gpu,ram,ram_total,swap,swap_total,load,temp,disk,disk_total,
      net_in,net_out,net_total_up,net_total_down,process_count,connections,connections_udp,uptime)
    select $1,time,coalesce(cpu,-1),coalesce(gpu,-1),coalesce(ram,-1),coalesce(ram_total,-1),coalesce(swap,-1),coalesce(swap_total,-1),
      load,temp,coalesce(disk,0),coalesce(disk_total,0),coalesce(net_in,-1),coalesce(net_out,-1),coalesce(net_total_up,-1),
      coalesce(net_total_down,-1),coalesce(process_count,-1),coalesce(connections,-1),coalesce(connections_udp,-1),coalesce(uptime,-1)
    from samples`,
    [uuid, JSON.stringify(samples)],
  )
  const gpus = samples.filter((x) => x.gpus.length).map(({ time, gpus }) => ({ time, gpus }))
  if (gpus.length)
    await db.query(
      `insert into gpu_snapshots (client,time,devices_json)
    select $1,time,gpus from jsonb_to_recordset($2::jsonb) as x(time timestamptz,gpus jsonb)`,
      [uuid, JSON.stringify(gpus)],
    )
}

function dueSamples(reports, last, intervalSec) {
  const threshold = thresholdMs(intervalSec)
  const samples = []
  for (const { sample } of reports) {
    const stamp = Date.parse(sample.time)
    if (stamp - last >= threshold) {
      last = stamp
      samples.push(sample)
    }
  }
  return samples
}

export async function ingest(s, state, actor, body, received = Date.now()) {
  rate(s, 'report:' + actor.uuid, 120)
  const reports = decode(body, received)
  const node = state.roster.get(actor.uuid)
  if (!node) throw forbidden()
  const newest = reports.at(-1)
  const fresh = !node.latest || newest.sample.time > node.latest.time
  const fields = fresh ? agentMetadata(node, reports) : {}
  if (!node.token_last_used_at || received - Date.parse(node.token_last_used_at) >= 900_000) {
    fields.token_last_used_at = new Date(received).toISOString()
    fields.token_last_used_ip = actor.ip
  }
  const due = dueSamples(reports, node.persisted, state.cfg.persistSec)
  const { batches, clocks } = dueLatency(node, reports, state.tasks, state.cfg.pingSec, received)
  const accepted = await state.capacity.reserve(state.cfg, due, batches)
  const samples = accepted ? due : []
  // Fast samples with no persistent changes still check revocation, but do not
  // take a row lock, open a write transaction or create WAL.
  if (!accepted && !Object.keys(fields).length) await verifyAgent(s.pool, actor)
  else
    await transaction(s.pool, async (db) => {
      await verifyAgent(db, actor, true)
      await applyMetadata(db, actor.uuid, fields)
      await saveSamples(db, actor.uuid, samples)
      if (accepted) await saveLatency(db, actor.uuid, batches)
    })
  if (accepted) node.clocks = clocks
  const ipChange = ['ipv4', 'ipv6'].some((k) => fields[k] && node[k] && fields[k] !== node[k])
  Object.assign(node, fields)
  if (samples.length) node.persisted = Date.parse(samples.at(-1).time)
  if (fresh) {
    node.latest = newest.sample
    // A delayed retry proves delivery, not a new observation. A stale batch must
    // not move the offline deadline forward or overwrite a newer measurement.
    const observed = Date.parse(newest.sample.time)
    const interval = Math.min(newest.interval || 60, Math.max(state.cfg.activeSec, state.cfg.idleSec))
    const ttl = reportGrace(interval)
    // A final fast sample can already be in flight when a slower policy
    // takes effect. Only timely samples qualify for the new grace period.
    const timely = received - observed <= ttl
    node.seen = Math.max(node.seen, timely ? received : observed)
    node.expires = timely
      ? node.seen + Math.max(ttl, policyGrace(state.cfg, state.viewers.activeCount() > 0))
      : Math.max(node.expires ?? 0, observed + ttl)
  }
  if (ipChange) await s.checks?.ipChanged?.(actor.uuid)
  for (const report of reports)
    if (report.probes.length) {
      await s.checks.report(actor.uuid, report.probes, Date.parse(report.sample.time))
    }
  return {
    response: { success: true, persisted: samples.length > 0 },
    metadataChanged: Object.keys(fields).length > 0,
  }
}
