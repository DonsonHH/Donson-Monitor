// The generator runs in the same process as the server. Combined CPU includes
// request generation, HTTP client decompression, verification and PostgreSQL.
import { scratch, freePort } from './scratch.mjs'
import { initialize } from './db.mjs'
import { connect } from './config.mjs'
import { seed, report } from './fixtures.mjs'
import { serve } from './native/serve.mjs'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { readFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import WebSocket from 'ws'
import { once } from 'node:events'
import assert from 'node:assert/strict'
const db = await scratch(),
  linux = process.platform === 'linux'
let app, socket, runtime
const random = () => randomBytes(32).toString('hex')
const quantile = (list, p) =>
  Number([...list].sort((a, b) => a - b)[Math.ceil(list.length * p) - 1].toFixed(2))
async function usage() {
  const memory = process.memoryUsage()
  const cpu = process.cpuUsage()
  const info = { nodeRssBytes: memory.rss, nodeUserAndSystemMs: (cpu.user + cpu.system) / 1000 }
  if (!linux) return info
  const parent = Number((await readFile(join(db.dir, 'pg', 'postmaster.pid'), 'utf8')).split('\n')[0])
  let pss = 0
  for (const row of execFileSync('ps', ['-o', 'pid=,ppid=', '-e'], { encoding: 'utf8' }).trim().split('\n')) {
    const [pid, ppid] = row.trim().split(/\s+/).map(Number)
    if (pid !== process.pid && pid !== parent && ppid !== parent) continue
    try {
      const text = await readFile(`/proc/${pid}/smaps_rollup`, 'utf8')
      pss += Number(text.match(/\nPss:\s+(\d+)/)?.[1] || 0)
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
    }
  }
  // pg_stat_database and a process snapshot are used for storage and memory.
  // CPU is reported separately for the server plus the embedded generator.
  return { ...info, combinedPssKiB: pss }
}
try {
  const pool = await db.create('monitor_bench'),
    password = random()
  await initialize(pool, password)
  runtime = connect({
    host: '127.0.0.1',
    port: db.port,
    user: 'cf_monitor_worker',
    database: 'monitor_bench',
    password,
  })
  const { nodes } = await seed(pool)
  const port = await freePort(),
    origin = 'http://127.0.0.1:' + port
  app = await serve({
    pool: runtime,
    port,
    origin,
    dir: join(db.dir, 'runtime'),
    jwt: random(),
    sandbox: true,
  })
  const tick = () => Promise.all(nodes.filter((n) => n.i !== 7).map((n) => report(origin, n)))
  await tick()
  const idle = await usage(),
    idleStart = performance.now()
  await delay(5000)
  const before = await usage(),
    start = performance.now()
  const idleNodeCpuPercent =
    (100 * (before.nodeUserAndSystemMs - idle.nodeUserAndSystemMs)) / (start - idleStart)
  let frames = 0,
    bytes = 0,
    firstBytes = 0
  async function subscribe() {
    const now = performance.now()
    socket = new WebSocket(origin.replace('http', 'ws') + '/api/public/live', {
      origin,
      handshakeTimeout: 3000,
    })
    socket.on('message', (data) => {
      frames++
      bytes += data.length
    })
    const [data] = await once(socket, 'message', { signal: AbortSignal.timeout(4000) })
    const initial = JSON.parse(data.toString())
    assert.equal(initial.type, 'snapshot')
    assert.equal(initial.clients.length, 9)
    assert.equal(initial.clients.filter((n) => n.status === 'online').length, 8)
    firstBytes = data.length
    return performance.now() - now
  }
  const firstMs = await subscribe(),
    latencies = [],
    history = [],
    historyWire = []
  let bootWire, bootBytes, reconnectMs
  for (let i = 0; i < 24; i++) {
    const at = performance.now()
    if (i === 12) {
      socket.terminate()
      reconnectMs = await subscribe()
    }
    if (i % 4 === 0) await tick()
    const a = performance.now(),
      reply = await fetch(origin + '/api/public/bootstrap', { headers: { 'Accept-Encoding': 'gzip' } })
    const body = await reply.text()
    assert(reply.ok && JSON.parse(body).clients.filter((n) => n.status === 'online').length === 8)
    bootWire = Number(reply.headers.get('content-length'))
    bootBytes = Buffer.byteLength(body)
    latencies.push(performance.now() - a)
    if (i % 3 === 0) {
      const begin = performance.now(),
        res = await fetch(origin + '/api/public/throughput?hours=24', {
          headers: { 'Accept-Encoding': 'gzip' },
        })
      assert(res.ok && (await res.json()).samples.length > 110)
      historyWire.push(Number(res.headers.get('content-length')))
      history.push(performance.now() - begin)
    }
    await delay(Math.max(0, 1000 - performance.now() + at))
  }
  const after = await usage(),
    seconds = (performance.now() - start) / 1000
  const {
    rows: [storage],
  } = await pool.query(
    `select pg_database_size(current_database())::int as database_bytes,pg_total_relation_size('records')::int as records_bytes,(select count(*)::int from records) as samples`,
  )
  assert(frames >= 7 && bytes > 2 * firstBytes)
  console.log(
    JSON.stringify({
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      seconds,
      synthetic: true,
      reporters: 9,
      onlinePublic: 8,
      viewers: 1,
      frames,
      bytes,
      firstBytes,
      bootWire,
      bootBytes,
      historyWire: quantile(historyWire, 0.5),
      firstMs,
      reconnectMs,
      p50ms: quantile(latencies, 0.5),
      p95ms: quantile(latencies, 0.95),
      historyP95ms: quantile(history, 0.95),
      ...storage,
      ...after,
      idleNodeCpuPercent,
      nodeCpuPercent: (after.nodeUserAndSystemMs - before.nodeUserAndSystemMs) / seconds / 10,
      dirKiB: linux ? Number(execFileSync('du', ['-sk', db.dir]).toString().split(/\s+/)[0]) : undefined,
    }),
  )
} finally {
  socket?.terminate()
  await app?.close()
  await runtime?.end()
  await db.close()
}
