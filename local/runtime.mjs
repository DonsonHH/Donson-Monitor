import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { join, resolve } from 'node:path'
import { mkdir, writeFile, unlink, copyFile, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { build } from 'esbuild'
import workerd from 'workerd'
import { rpcFor } from './db.mjs'

const here = fileURLToPath(new URL('.', import.meta.url))
const random = () => randomBytes(32).toString('hex')
// The cloud function measures age from now(). Use the captured timestamp for a frozen candidate.
async function historicalSites(pool, snapshot, params) {
  const { rows } = await pool.query(
    `
    with bounds as (
      select $1::timestamptz as cutoff, least(72,greatest(1,$2::int)) as hours,
             least(120,greatest(1,$3::int)) as slices
    )
    select m.id::int as id,m.name,case when m.hide_url then null else m.url end as url,
           m.method,m.hide_url,m.interval_sec,m.status,m.last_checked_at,m.last_status_code,
           m.last_raw_status_code,m.last_latency_ms,m.last_effective_reason,
           coalesce((select jsonb_agg(to_jsonb(r)-'bucket' order by r.checked_at desc) from (
             select distinct on (bucket)
               floor(extract(epoch from (b.cutoff-w.checked_at))/greatest(60,floor(b.hours*3600/b.slices))) as bucket,
               w.checked_at,w.ok,w.effective_status,w.effective_reason,w.status_code,w.raw_status_code,
               w.latency_ms,w.source_type
             from public.website_checks w where w.monitor_id=m.id and w.config_revision=m.config_revision
               and w.checked_at>b.cutoff-b.hours*interval '1 hour' and w.checked_at<=b.cutoff
               and (w.source_type='worker' or w.effective_status='up' or not m.agent_probe_status_enabled)
             order by bucket,w.checked_at desc,w.id desc
           ) r),'[]'::jsonb) as checks
    from public.website_monitors m cross join bounds b
    where not m.hidden order by m.sort_order,m.id`,
    [snapshot, params.period_hours ?? 24, params.check_limit ?? 120],
  )
  return rows
}
async function bridge(pool, key, snapshot, websitePolicy) {
  const rpc = await rpcFor(pool, websitePolicy)
  const server = createServer(async (req, res) => {
    const name = req.url.match(/^\/rest\/v1\/rpc\/(cfm_[a-z0-9_]+)$/)?.[1]
    if (req.method !== 'POST' || req.headers.apikey !== key || !name) {
      res.writeHead(404).end()
      return
    }
    try {
      const chunks = []
      let total = 0
      for await (const part of req) {
        if ((total += part.length) > 67108864) {
          res.writeHead(413).end()
          return
        }
        chunks.push(part)
      }
      if (snapshot && name === 'cfm_candidate_samples') {
        // Snapshot values are historical. Never include private, hidden or unregistered clients.
        const {
          rows: [row],
        } = await pool.query(`select coalesce(jsonb_object_agg(c.uuid,to_jsonb(r)), '{}'::jsonb) as samples
        from public.clients c join lateral (
          select time,cpu,gpu,ram,ram_total,swap,swap_total,load,temp,disk,disk_total,
          net_in,net_out,net_total_up,net_total_down,process_count,connections,connections_udp,uptime
          from public.records where client=c.uuid order by time desc,id desc limit 1
        ) r on true where c.hidden=0`)
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(row.samples))
        return
      }
      const args = JSON.parse(Buffer.concat(chunks).toString())
      const result =
        snapshot && name === 'cfm_public_websites'
          ? await historicalSites(pool, snapshot, args)
          : await rpc(name, args)
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result ?? null))
    } catch (e) {
      console.error('Database operation failed', name, e.code || e.name)
      res.writeHead(500).end('Database operation failed')
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server
}
function manifest({
  origin,
  port,
  bridgePort,
  jwt,
  key,
  tick,
  ready,
  sandbox,
  assets,
  demo,
  snapshot,
  schedule,
}) {
  const bindings = {
    SITE_ORIGIN: origin,
    READY: ready,
    JWT_SECRET: jwt,
    TICK_KEY: tick,
    SUPABASE_URL: 'http://local.invalid',
    SUPABASE_SECRET_KEY: key,
  }
  if (sandbox && demo) bindings.SANDBOX_LOGIN = demo
  if (snapshot) bindings.CANDIDATE_SNAPSHOT = snapshot
  if (!schedule || sandbox) bindings.LOCAL_JOBS_PAUSED = '1'
  const text = Object.entries(bindings)
    .map(([name, value]) => '(name="' + name + '", text=' + JSON.stringify(value) + ')')
    .join(',\n')
  return `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
 services = [
  (name="monitor", worker=(
   modules=[(name="entry.mjs", esModule=embed "worker.mjs")],
   compatibilityDate="2026-06-21", compatibilityFlags=["nodejs_compat"],
   bindings=[${text},
    (name="LOCAL_RPC",service="rpc"),(name="FILES",service="assets"),
    (name="LIVE_DATA",durableObjectNamespace="LiveDataDO"),(name="RATE_LIMIT",durableObjectNamespace="RateLimitDO")],
   durableObjectNamespaces=[(className="LiveDataDO",uniqueKey="monitor-live-v1",enableSql=true),
      (className="RateLimitDO",uniqueKey="monitor-rate-v1",enableSql=true)],
   durableObjectStorage=(localDisk="state")
  )),
  (name="rpc",external=(address="127.0.0.1:${bridgePort}",http=())),
  (name="state",disk=(path="objects",writable=true)),
  (name="assets",disk=(path=${JSON.stringify(assets.replaceAll('\\', '/'))})),
  (name="internet",network=(allow=[${sandbox || snapshot || !schedule ? '' : '"public"'}],tlsOptions=(trustBrowserCas=true)))
 ],
 sockets=[(name="web",address="127.0.0.1:${port}",http=(),service="monitor")]
);`
}

export async function serve({
  pool,
  dir,
  origin,
  port,
  jwt,
  sandbox = false,
  demo,
  schedule = false,
  websitePolicy = [],
  snapshot,
  assets = resolve(here, '../frontend/dist'),
}) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || !jwt || Buffer.byteLength(jwt) < 32)
    throw Error('Invalid port or signing secret')
  if (
    new URL(origin).origin !== origin ||
    (!sandbox && !origin.startsWith('https://')) ||
    (sandbox && origin !== 'http://127.0.0.1:' + port)
  )
    throw Error('Invalid canonical origin')
  if (
    snapshot &&
    (demo || schedule || sandbox || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(snapshot))
  )
    throw Error('Invalid snapshot mode')
  const base = 'http://127.0.0.1:' + port,
    key = random(),
    tick = random(),
    ready = random()
  await mkdir(join(dir, 'objects'), { recursive: true, mode: 0o700 })
  if (!sandbox && !(await stat(join(assets, 'index.html'))).isFile()) throw Error('Missing web bundle')
  if (sandbox) await mkdir(assets, { recursive: true })
  const bundle = join(here, 'built', 'worker.mjs')
  if (await stat(bundle).catch(() => false)) await copyFile(bundle, join(dir, 'worker.mjs'))
  else
    await build({
      entryPoints: [join(here, 'entry.mjs')],
      outfile: join(dir, 'worker.mjs'),
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      external: ['node:*', 'cloudflare:*'],
      logLevel: 'silent',
    })
  const server = await bridge(pool, key, snapshot, websitePolicy)
  const file = join(dir, 'runtime.capnp')
  let proc,
    timer,
    closing = false
  const close = async () => {
    if (closing) return
    closing = true
    clearInterval(timer)
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      const closed = once(proc, 'exit')
      proc.kill()
      await closed
    }
    server.closeAllConnections()
    await new Promise((ok) => server.close(ok))
    await unlink(file).catch(() => {})
  }
  try {
    await writeFile(
      file,
      manifest({
        origin,
        port,
        bridgePort: server.address().port,
        jwt,
        key,
        tick,
        ready,
        sandbox,
        assets,
        demo,
        snapshot,
        schedule,
      }),
      { mode: 0o600 },
    )
    proc = spawn(workerd.default ?? workerd, ['serve', 'runtime.capnp'], {
      cwd: dir,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH },
    })
    const done = once(proc, 'exit')
    proc.stderr.on('data', (d) => {
      if (sandbox && process.env.DEBUG_MONITOR)
        console.error(
          String(d).replaceAll(jwt, '***').replaceAll(key, '***').replaceAll(tick, '***').slice(0, 650),
        )
    })
    const host = new URL(origin).host
    const local = async (path, method) => {
      const { request } = await import('node:http')
      return new Promise((ok, no) => {
        const headers = method === 'GET' ? { host } : { host, authorization: 'Bearer ' + tick }
        const req = request(
          base + path,
          { headers, method, timeout: method === 'GET' ? 2000 : 110000 },
          (res) => {
            res.resume()
            ok(method === 'GET' && res.headers['x-monitor-ready'] !== ready ? 0 : res.statusCode)
          },
        )
        req
          .on('timeout', () => req.destroy())
          .on('error', no)
          .end()
      })
    }
    for (let i = 0; i < 100; i++) {
      if (proc.exitCode !== null || proc.signalCode !== null) throw Error('workerd stopped during startup')
      if ((await local('/__ready', 'GET').catch(() => 0)) === 204) break
      if (i === 99) throw Error('Service readiness timeout')
      await delay(80)
    }
    await unlink(file)
    let running = false
    let failedRounds = 0
    const runMaintenance = async () => {
      if (running || closing || !schedule || sandbox || snapshot) return false
      running = true
      try {
        const ok = (await local('/__tick', 'POST').catch(() => 0)) === 204
        if (!ok) console.error('Monitor maintenance failed. Consecutive rounds:', ++failedRounds)
        else if (failedRounds) {
          console.info('Monitor maintenance recovered after failed rounds:', failedRounds)
          failedRounds = 0
        }
        return ok
      } finally {
        running = false
      }
    }
    if (schedule && !sandbox) timer = setInterval(runMaintenance, 120000)
    return { close, done, pid: proc.pid, runMaintenance }
  } catch (e) {
    await close()
    throw e
  }
}
